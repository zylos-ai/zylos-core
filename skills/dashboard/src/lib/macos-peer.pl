use strict;
use warnings;
use Config;
use JSON::PP qw(encode_json);

# Darwin LP64: sysctl(2) is syscall 202, and size_t is 64 bits.
sub sysctl_read {
    my ($capacity, @mib) = @_;
    my $name = pack('i*', @mib);
    my $data = "\0" x $capacity;
    my $length = pack('Q', $capacity);
    my $buffer = $capacity ? $data : 0;
    return if syscall(202, $name, scalar @mib, $buffer, $length, 0, 0) != 0;
    return ($buffer, unpack('Q', $length));
}

sub start_time {
    my ($pid) = @_;
    # CTL_KERN, KERN_PROC, KERN_PROC_PID. kinfo_proc starts with extern_proc,
    # whose first union contains the process start timeval.
    my (undef, $capacity) = sysctl_read(0, 1, 14, 1, $pid);
    return unless defined($capacity) && $capacity >= 16 && $capacity <= 16384;
    my ($data, $length) = sysctl_read($capacity, 1, 14, 1, $pid);
    return unless defined($length) && $length >= 16 && $length <= $capacity;
    my ($seconds, $micros) = unpack('qi', $data);
    return unless $seconds > 0 && $micros >= 0 && $micros < 1_000_000;
    return $seconds * 1_000_000 + $micros;
}

sub parse_arguments {
    my ($data, $length, $expected, $capacity) = @_;
    # XNU rounds the size query up to a multiple of four. The read can return
    # fewer bytes, and filling the entire buffer does not prove completeness.
    return unless defined($length) && defined($expected) && $length > 4 &&
        $length <= length($data) && $length < $capacity && $expected == (($length + 3) & ~3);
    $data = substr($data, 0, $length);
    my $argc = unpack('i', $data);
    my $path_end = index($data, "\0", 4);
    return unless $path_end > 4;
    my $executable = substr($data, 4, $path_end - 4);
    my $offset = $path_end + 1;
    $offset++ while $offset < $length && substr($data, $offset, 1) eq "\0";
    return unless $argc > 0 && $argc <= $length - $offset;

    my @argv;
    for (1 .. $argc) {
        my $end = index($data, "\0", $offset);
        return if $end < 0;
        push @argv, substr($data, $offset, $end - $offset);
        $offset = $end + 1;
    }
    # Match the Linux launch check. Inspect only the argc entries.
    my $flags = join(' ', @argv);
    $flags =~ tr/_/-/;
    $flags =~ s/["'\\]//g;
    return {
        node => $executable =~ m{(?:^|/)(?:node|nodejs)\z} ? 1 : 0,
        argvDebug => $flags =~ /--inspect|--no-disable-sigusr1|--debug/ ? 1 : 0,
    };
}

sub arguments {
    my ($pid) = @_;
    # CTL_KERN, KERN_ARGMAX and KERN_PROCARGS2. XNU reserves one int for argc.
    my ($argmax_data, $argmax_length) = sysctl_read(4, 1, 8);
    return unless defined($argmax_length) && $argmax_length == 4;
    my $argmax = unpack('i', $argmax_data);
    return unless $argmax >= 4096 && $argmax <= 4 * 1024 * 1024;
    my $capacity = $argmax + 4;
    my (undef, $expected) = sysctl_read(0, 1, 49, $pid);
    my ($data, $length) = sysctl_read($capacity, 1, 49, $pid);
    return parse_arguments($data, $length, $expected, $capacity);
}

sub peer_pid {
    my ($socket) = @_;
    # SOL_LOCAL = 0, LOCAL_PEERPID = 2.
    my $value = getsockopt($socket, 0, 2);
    return unless defined($value) && length($value) == 4;
    my $pid = unpack('i', $value);
    return $pid > 0 ? $pid : undef;
}

sub evidence {
    my ($socket) = @_;
    my $pid = peer_pid($socket) or return;
    my $start = start_time($pid) or return;
    my $args = arguments($pid) or return;
    my $last_pid = peer_pid($socket) or return;
    return unless $last_pid == $pid && (start_time($last_pid) // 0) == $start;
    return { %$args, pid => $pid, start => $start, complete => 1 };
}

# The fixed-byte parser tests load this file without opening a socket.
unless (caller) {
    my $result;
    if ($^O eq 'darwin' && $Config{ptrsize} == 8 && open(my $socket, '<&3')) {
        $result = evidence($socket);
    }
    print encode_json($result // { complete => 0 });
}
1;

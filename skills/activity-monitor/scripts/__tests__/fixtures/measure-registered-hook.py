"""Measure fresh registered Node hook processes on a Linux Runner."""
import json
import os
from pathlib import Path
import resource
import socket
import subprocess
import sys
import time


def child_cpu_seconds():
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    return usage.ru_utime + usage.ru_stime


def measure(case, count):
    monitor = Path(os.environ["ZYLOS_DIR"]) / "activity-monitor"
    run = monitor / "session-groups" / os.environ["ZYLOS_SESSION_GROUP"]
    run.mkdir(parents=True)
    stat = Path("/proc/self/stat").read_text().rsplit(")", 1)[1].split()
    (run / "pane-process.json").write_text(json.dumps({
        "v": 1, "runId": os.environ["ZYLOS_RUN_ID"], "runtime": "claude",
        "panePid": os.getpid(), "paneStart": stat[19],
    }))
    output = run / case["output"]
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(str(monitor / "am.sock"))
        listener.listen()
        listener.settimeout(1)
        samples = []
        window_start = time.monotonic()
        for _ in range(count):
            output.unlink(missing_ok=True)
            cpu_before = child_cpu_seconds()
            started = time.monotonic()
            # The registered /bin/sh command execs Node in the same PID.
            result = subprocess.run(["/bin/sh", "-c", case["command"]],
                                    input=json.dumps(case["payload"]), text=True,
                                    capture_output=True, check=True, timeout=15)
            wall_ms = (time.monotonic() - started) * 1000
            cpu_ms = (child_cpu_seconds() - cpu_before) * 1000
            if result.stdout or result.stderr:
                raise RuntimeError(f"Unexpected output from {case['name']}: {result!r}")
            # json.loads rejects multiple records. Removing the previous output
            # ensures this sample must produce a fresh record.
            record = json.loads(output.read_text())
            for key, expected in case["fields"].items():
                if key not in record or record[key] != expected:
                    raise RuntimeError(f"{case['name']}: unexpected {key}: {record!r}")
            if case["output"] == "statusline.json":
                identity = record["zylos"]
                captured_at = identity.get("capturedAt")
                expected = {"v": 1, "runId": os.environ["ZYLOS_RUN_ID"],
                            "sessionGroup": os.environ["ZYLOS_SESSION_GROUP"], "capturedAt": captured_at}
                if identity != expected or type(captured_at) is not int:
                    raise RuntimeError(f"Incorrect statusLine identity: {identity!r}")
            if case["fields"].get("type") == "runtime_health":
                with listener.accept()[0] as connection, connection.makefile() as stream:
                    connection.settimeout(1)
                    wake = json.loads(stream.readline())
                    if wake.get("type") != "health_events_ready" or wake.get("version") != 1:
                        raise RuntimeError(f"Incorrect health wake: {wake!r}")
            if (monitor / "hook-activity-errors.log").exists():
                raise RuntimeError(f"{case['name']} reported a classification or publication error")
            samples.append({"cpuMs": cpu_ms, "wallMs": wall_ms})
        return {"samples": samples, "windowSeconds": time.monotonic() - window_start}


case = json.load(sys.stdin)
print(json.dumps(measure(case, int(sys.argv[1]))))

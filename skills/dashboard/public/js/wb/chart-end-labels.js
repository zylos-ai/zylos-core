/**
 * Vertical centres for line-chart end labels, so labels of lines that end close together do not overlap.
 *
 * `ys` are the wanted centres (each line's last point, in canvas pixels); the result holds one centre per input, in
 * input order. Labels keep their top-to-bottom order (equal centres keep input order), sit at least `gap` apart and stay
 * within [top, bottom]. A label that does not collide keeps its centre. Labels that collide form a group spread `gap`
 * apart around the mean of their wanted centres; a group is kept inside the bounds as it forms, and a group moved by
 * the bounds or by a merge is checked again against the group above it. When the labels cannot fit `gap` apart they
 * are spread evenly from top to bottom instead.
 */
export function spreadLabels(ys, { gap, top, bottom }) {
  const count = ys.length;
  const low = Math.max(top, bottom);
  const clamp = (value, max) => Math.min(Math.max(value, top), max);
  const order = ys.map((y, index) => index).sort((a, b) => ys[a] - ys[b] || a - b);
  const result = new Array(count);
  if (count > 1 && (count - 1) * gap > low - top) {
    const step = (low - top) / (count - 1);
    order.forEach((index, rank) => { result[index] = top + rank * step; });
    return result;
  }
  const groups = [];
  for (const index of order) {
    let group = { members: [index], sum: ys[index] };
    group.start = clamp(ys[index], low);
    for (let previous = groups.at(-1); previous && group.start - (previous.start + (previous.members.length - 1) * gap) < gap;
      previous = groups.at(-1)) {
      groups.pop();
      const members = previous.members.concat(group.members), sum = previous.sum + group.sum;
      const span = (members.length - 1) * gap;
      group = { members, sum, start: clamp(sum / members.length - span / 2, low - span) };
    }
    groups.push(group);
  }
  for (const group of groups) group.members.forEach((index, rank) => { result[index] = group.start + rank * gap; });
  return result;
}

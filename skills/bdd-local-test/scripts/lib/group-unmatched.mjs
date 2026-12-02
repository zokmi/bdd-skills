export function groupUnmatched(paths) {
  const groups = [];
  for (const file of paths) {
    const split = file.lastIndexOf('/') + 1;
    const directory = file.slice(0, split);
    let group = groups.at(-1);
    if (!group || group.directory !== directory) {
      group = { directory, files: [] };
      groups.push(group);
    }
    group.files.push(file.slice(split));
  }
  return { unmatchedCount: paths.length, unmatchedGroups: groups };
}

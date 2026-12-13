// Fail closed on unknown versions. Older CLIs can interpret an unsupported slash command as a prompt.
export function usageArgs(version, appDataDir) {
  const match = version.match(/\b(\d+)\.(\d+)\.(\d+)\b/);
  if (!match || (appDataDir && appDataDir !== 'antigravity-cli')) throw new Error('Unsupported usage profile');
  const [, major, minor, patch] = match.map(Number);
  if (major > 1 || major === 1 && (minor > 5 || minor === 5 && patch >= 22)) return ['usage', '--json'];
  if (major === 1 && minor === 5 && patch >= 16) return ['-p', '/usage', '--output-format', 'json', '--print-timeout', '18s'];
  throw new Error('Unsupported usage command');
}

const record = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};

function bucket(window, remaining, resetMs) {
  const rounded = remaining === 0 || remaining === 100 ? remaining
    : Math.min(99.9, Math.max(0.1, Math.round(remaining * 10) / 10));
  const result = { window, remainingPercent: rounded };
  // An unused bucket can carry the Unix epoch.
  if (resetMs > 0 && Number.isFinite(new Date(resetMs).getTime())) result.resetsAt = new Date(resetMs).toISOString();
  return result;
}

export function agyQuota(data) {
  const root = record(data);
  const command = record(root.command);
  if (root.num_turns || (command.name && command.name !== 'usage')) return [];
  const groups = record(command.data).groups ?? root.groups ?? record(root.data).groups;
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((entry, index) => {
    const group = record(entry);
    if (!Array.isArray(group.buckets)) return [];
    const windows = [];
    for (const item of group.buckets) {
      const { window, remaining_fraction: fraction, reset_time: reset } = record(item);
      if ((window !== '5h' && window !== 'weekly') || typeof fraction !== 'number'
        || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      windows.push(bucket(window, fraction * 100, typeof reset === 'string' ? Date.parse(reset) : 0));
    }
    if (!windows.length) return [];
    const name = typeof group.name === 'string' ? group.name.replace(/[\r\n]/g, ' ').slice(0, 80) : '';
    const labels = typeof group.description === 'string' && /^Models within this group:/i.test(group.description)
      ? group.description.slice(group.description.indexOf(':') + 1).split(',') : [];
    const modelIds = labels.map((label) => {
      const slug = label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');
      if (slug === 'orchestrator-carbon') return 'gemini-pro-orchestrator';
      if (slug.startsWith('orchestrator-')) return 'gemini-pro-' + slug;
      return slug;
    }).filter((id) => id && id.length <= 96);
    return [{ id: 'agy-' + index, name: name || 'AGY ' + (index + 1), windows,
      ...(modelIds.length ? { modelIds } : {}) }];
  });
}

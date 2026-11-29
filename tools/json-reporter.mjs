// node:test reporter: writes { total, passed, failed, groups: [{ name, tests: [{ name, ok }] }] }.
export default async function* reporter(source) {
  const groups = [];
  let pending = [];
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const ok = type === 'test:pass';
    if (data.details?.type === 'suite' && data.nesting === 0) {
      groups.push({ name: data.name, tests: pending });
      pending = [];
    } else if (data.nesting === 1) {
      pending.push({ name: data.name, ok });
    }
  }
  const all = groups.flatMap((g) => g.tests);
  const passed = all.filter((t) => t.ok).length;
  yield JSON.stringify({ ran: new Date().toISOString(), node: process.version, total: all.length, passed, failed: all.length - passed, groups }, null, 1);
}

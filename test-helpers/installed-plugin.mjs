import fs from 'node:fs';
import path from 'node:path';

// The marketplace record and cache folder Droid leaves for an installed plugin. Returns the updateCheck
// dependency that points the router at that folder. A local source keeps the update check silent.
export function installedRouter(home, {
  marketplace = 'droid-workstream-router', source = { source: 'local' },
} = {}) {
  const droidDir = path.join(home, '.' + 'factory', 'plugins');
  const records = path.join(droidDir, 'known_marketplaces');
  fs.mkdirSync(records, { recursive: true });
  fs.writeFileSync(path.join(records, 'router.json'), JSON.stringify({ name: marketplace, entry: { source } }));
  return {
    pluginRoot: path.join(droidDir, 'cache', `${marketplace}-0123456789ab`, 'workstream-router-0123456789ab', '0123456789ab'),
  };
}

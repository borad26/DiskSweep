// The Appearance settings, kept in a small file in DiskSweep's own folder.
const fs = require('./realfs');

const THEMES = ['system', 'light', 'dark'];
const MAPS = ['mixed', 'accent', 'grey'];
const isColor = (c) => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);
const percent = (n) => (Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 0);

// Anything missing or damaged falls back to the default look.
function clean(s) {
  const v = s && typeof s === 'object' ? s : {};
  const bar = v.titleBar || {};
  const colors = Array.isArray(v.colors) ? v.colors.filter(isColor).slice(0, 3).map((c) => c.toLowerCase()) : [];
  return {
    theme: THEMES.includes(v.theme) ? v.theme : 'system',
    colors: colors.length ? colors : null, // the first one is the main colour
    strength: percent(v.strength), // how much of them the background gets
    linked: v.linked === true,
    map: MAPS.includes(v.map) ? v.map : 'mixed',
    titleBar: { light: isColor(bar.light) ? bar.light : '#f2f2f1', dark: isColor(bar.dark) ? bar.dark : '#181818' },
  };
}

function load(file) {
  try {
    return clean(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return clean();
  }
}

function save(file, settings) {
  try {
    fs.writeFileSync(file, JSON.stringify(settings, null, 2));
  } catch {
    /* the colours still apply until DiskSweep is closed */
  }
}

module.exports = { clean, load, save };

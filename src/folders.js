// Plain explanations for folders people often find on a full drive. null if there's nothing to say.
// safe: 'yes' (comes back or isn't needed), 'care' (depends on you), 'no' (leave it alone)
const path = require('path');

const USER = 'users\\\\[^\\\\]+';
const LOCAL = `${USER}\\\\appdata\\\\local`;
const PROGRAMS = 'program files( \\(x86\\))?';
const STEAM = '.*\\\\steamapps';

const FOLDERS = [
  ['windows', 'no', 'Windows itself.'],
  ['windows\\\\winsxs', 'no', 'Parts of Windows and its updates. Only Disk Cleanup can shrink it safely.'],
  ['windows\\\\system32', 'no', 'The heart of Windows.'],
  ['windows\\\\installer', 'no', 'Needed to repair, update or remove programs.'],
  ['windows\\\\softwaredistribution', 'no', 'Windows Update downloads. The Cleaner page can clear the old ones.'],
  ['windows\\.old', 'care', 'Your previous Windows, kept so you can go back. Remove it with Disk Cleanup or Windows Settings.'],
  ['\\$windows\\.~bt', 'care', 'Files for a Windows upgrade. Remove them with Disk Cleanup once the upgrade is done.'],
  ['\\$recycle\\.bin', 'no', 'The Recycle Bin. Empty it to get this space back.'],
  ['\\$sysreset', 'care', 'Logs from resetting Windows.'],
  ['system volume information', 'no', 'Restore points. Change how much they may use in Windows, under System Protection.'],
  ['recovery', 'no', 'Lets Windows repair itself.'],
  ['perflogs', 'no', 'Windows performance logs, usually empty.'],
  ['programdata', 'no', 'Data that programs share between everyone who uses this PC.'],
  ['programdata\\\\package cache', 'no', 'Setup files programs need to repair or remove themselves.'],
  [PROGRAMS, 'no', 'Installed programs. Remove them on the Uninstall page.'],
  [`${PROGRAMS}\\\\windowsapps`, 'no', 'Apps and games from the Microsoft Store. Remove them in Windows Settings.'],
  [`${PROGRAMS}\\\\[^\\\\]+`, 'no', 'Belongs to an installed program. Use the Uninstall page instead of deleting it.'],
  ['users', 'no', 'Everything that belongs to the people who use this PC.'],
  [USER, 'no', 'Everything that belongs to this user.'],
  [`${USER}\\\\downloads`, 'care', 'Things you downloaded. Often full of setup files you no longer need.'],
  [`${USER}\\\\videos`, 'care', 'Your videos. Game recordings end up here too.'],
  [`${USER}\\\\onedrive[^\\\\]*`, 'care', 'Synced with OneDrive. Deleting something here deletes it on your other devices too.'],
  [`${USER}\\\\appdata`, 'no', 'Settings and data your programs keep for you.'],
  [`${USER}\\\\appdata\\\\(local|locallow|roaming)`, 'no', 'Settings and data your programs keep for you. Look inside for the big ones.'],
  [`${LOCAL}\\\\temp`, 'care', 'Temporary files. The Cleaner page skips the ones in use.'],
  [`${LOCAL}\\\\packages`, 'no', 'Data of Microsoft Store apps.'],
  [`${LOCAL}\\\\nvidia\\\\(dxcache|glcache)`, 'yes', 'Graphics data built while games run. Games rebuild it, and may stutter at first.'],
  [`${LOCAL}\\\\d3dscache`, 'yes', 'Graphics data built while games run. It comes back by itself.'],
  [`${LOCAL}\\\\crashdumps`, 'yes', 'Saved when a program crashed. Only useful to its developer.'],
  [`${LOCAL}\\\\(npm-cache|pip\\\\cache|yarn\\\\cache)`, 'yes', 'Downloaded code packages. They are downloaded again when needed.'],
  [`${LOCAL}\\\\docker`, 'care', 'Docker images and containers. Clean them up in Docker.'],
  ['.*\\\\node_modules', 'care', 'Packages of a code project. "npm install" brings them back.'],
  [`${STEAM}`, 'no', 'Your Steam games. Uninstall them in Steam.'],
  [`${STEAM}\\\\common\\\\[^\\\\]+`, 'care', 'A Steam game. If it is still installed, uninstall it in Steam.'],
  [`${STEAM}\\\\shadercache`, 'yes', 'Graphics data for Steam games. It comes back by itself.'],
  [`${STEAM}\\\\workshop`, 'care', 'Mods and other items from the Steam Workshop.'],
  ['xboxgames', 'care', 'Games from the Xbox app. Uninstall them there.'],
  ['riot games', 'care', 'Riot games such as League of Legends. Uninstall them in Windows Settings.'],
].map(([where, safe, text]) => ({ re: new RegExp(`^[a-z]:\\\\${where}$`, 'i'), safe, text }));

function aboutFolder(p) {
  const full = path.win32.normalize(p).replace(/\\+$/, '');
  const hit = FOLDERS.find((f) => f.re.test(full));
  return hit ? { safe: hit.safe, text: hit.text } : null;
}

module.exports = { aboutFolder };

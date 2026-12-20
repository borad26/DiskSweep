# DiskSweep

A Windows app that shows what's filling up your drive and helps you clear it out.

It started with a full C: drive and one question: after you uninstall a 100 GB game, do you
really get 100 GB back? Usually not quite. So DiskSweep has a TreeSize-style map and a
CCleaner-style cleaner, and it can also measure your drive before you install a game and
show you afterwards exactly what stayed behind.

![Disk map](docs/map.png)

The pictures here show a made-up drive, not a real one.

## Download

Get the installer or the portable .exe from the
[Releases page](https://github.com/borad26/DiskSweep/releases/latest). Neither needs administrator
rights.

The builds aren't code-signed, so the first time you run one Windows shows "Windows
protected your PC". Click *More info*, then *Run anyway*. If you'd rather not trust a
stranger's .exe, build it yourself (see below).

## The pages

**Disk map.** Scan a drive and every folder becomes a box. Click to go in, Backspace to come
back out. Right-click a folder to open or delete it. Common folders get a short
explanation and a hint whether they're safe to delete, and below the list you see how much space
the scan couldn't look into.

**What grew.** Every finished scan of a whole drive is saved (about 100 KB each, up to 30 per
drive). Pick two dates to see which folders grew or shrank in between. The records hold folder
names and sizes, stay on your PC, and can be deleted from the same page.

![What grew](docs/grew.png)

**Large files.** The 500 biggest files from the last scan, with a filter. Windows' own
`pagefile.sys` and `hiberfil.sys` are listed too, but can't be deleted from here.

**Duplicates.** Compares what's inside the files, so renamed copies are found too. You can't
delete the last copy of something, and files that belong to a program or a code project are
hidden, because those duplicates are usually there for a reason.

**Cleaner.** Shader caches, temp files, crash dumps, and npm, pip and browser caches. The full
list is in [src/cleaner.js](src/cleaner.js), and nothing outside it is touched.

**Leftovers.** Finds old setup files, repacks, ISOs and archives, then checks whether you
already have the program. An archive is only called safe if its name says it's an installer, or
if every file in the zip is already unpacked next to it.

**Uninstall.** Starts the program's own uninstaller, waits for it, then lists the folders it
forgot. Registry entries are left alone.

**Games.** Steam and Epic games by size, what old Steam games left behind, and the
before-and-after measuring.

**Memory.** What's using your RAM and what starts with Windows. There is no "free up RAM"
button, because those only push memory out to disk.

**Security.** Buttons for Microsoft Defender's scans, plus a check for things like
`photo.jpg.exe`. DiskSweep has no virus engine of its own and never changes Defender's
settings.

**Appearance.** Light or dark, and your own colours: drag up to three dots around a colour wheel
and they blend into the background. The disk map can use them too.

![Duplicates](docs/duplicates.png)

## Before you delete things

- Every delete asks first, and Cancel is the default button. You choose between the Recycle
  Bin and deleting permanently.
- Windows, Program Files, Users and other folders Windows needs can't be deleted at all.
- Game folders that look like they contain saves can't be deleted from the Games and Uninstall
  pages. The check goes by file and folder names, so it can miss an unusual one.
- The temp folder cleaner skips anything newer than 24 hours.
- Nothing is uploaded. The app only goes online when you ask Defender to update its
  definitions.

## Known gaps

- Windows 10 and 11, 64-bit only. It's been used on Windows 11, not tested on 10.
- Microsoft Store apps aren't on the Uninstall page. There's a button to Windows Settings.
- Folders that need administrator rights show up as unreadable unless you run it as admin.
- Comparing a scan from before 0.7.0 with a newer one leaves the Windows folder out, because older
  versions counted some of its files twice.
- The disk scan walks folders normally. It doesn't read the NTFS file table like WizTree does,
  so it's slower.

## Building it

You need Node.js. `npm test` runs the tests, which only touch their own temporary folder.

```powershell
npm install
npm start        # run it
npm run dist     # build the installer and portable .exe into dist\
npm run icon     # redraw the icon after editing build/make-icon.js
```

`main.js` has the window and the confirmation dialogs, `src/` does the work, and `renderer/` is
the interface: plain HTML, CSS and JavaScript, no framework.

For a quick check after a change, set `DISKSWEEP_SELFTEST` to an existing empty folder and
`DISKSWEEP_SELFTEST_PATH` to a folder to scan, then run `npm start`. It opens each page, saves
screenshots and quits. `DISKSWEEP_THEME=light` or `dark` forces a theme.

## License

[MIT](LICENSE). Use it, change it and share it, as long as the license text stays with it.

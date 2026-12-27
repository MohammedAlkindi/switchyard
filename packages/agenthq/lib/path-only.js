"use strict";

// Load this before starting any program by name. Windows looks for the program in the folder it
// is to run in before it looks on PATH, and Agent HQ runs git inside sessions' folders: a git.exe
// in one of them would run instead of git. With this variable set, Windows looks only on PATH.
// Node honours it from version 22, and Agent HQ needs 22.12. Other systems ignore it.
process.env.NoDefaultCurrentDirectoryInExePath = "1";

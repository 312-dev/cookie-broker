// Extension presence marker - content script.
//
// The app has no way to detect an installed extension on its own, so this
// stamps a flag it can read: document.documentElement.dataset.lwExtension.
// The app uses that to decide whether a Buy click should navigate the
// current tab (extension present, so "back" is ordinary history navigation
// and restores the list's scroll position, filters and lazily-loaded rows)
// or open a new tab (no extension, nothing to return to in this tab).
//
// Runs at document_start (see manifest.json) so the flag is on the document
// before anything can read it. The app checks it when a Buy link is actually
// clicked rather than when it wires the page up, so a later injection would
// usually still be in time; document_start is what makes "usually" not need
// to be reasoned about.
//
// A content script's DOM writes land on the same document the page's own
// scripts see, even though the two run in separate ("isolated") JS worlds
// with no shared variables - so setting the dataset attribute here is enough
// for the page to read it, no messaging required.
document.documentElement.dataset.lwExtension = "1";

/* global ObjC, $ */
// Run by the system osascript JavaScript runtime.
ObjC.import('AppKit');

function filePaths(urls) {
  const paths = [];
  for (let i = 0; i < Number(urls.count); i++) {
    const url = urls.objectAtIndex(i);
    if (url.isFileURL) paths.push(ObjC.unwrap(url.path));
  }
  return paths;
}

function configurePicker(panel, mode) {
  panel.title = 'Piko';
  panel.canCreateDirectories = false;
  panel.directoryURL = $.NSFileManager.defaultManager
    .URLsForDirectoryInDomains($.NSDocumentDirectory, $.NSUserDomainMask).firstObject;
  if (mode === 'html') {
    panel.allowedFileTypes = ['public.html', 'public.zip-archive'];
    panel.message = 'Import a copy of an HTML file, site folder, or ZIP.';
    panel.prompt = 'Import copy';
  } else if (mode === 'files') {
    panel.message = 'Add file or folder paths to the terminal prompt.';
    panel.prompt = 'Choose';
  } else {
    panel.message = 'Select a local folder.';
    panel.prompt = 'Select folder';
  }
  // Setting the file-type filter can reset the panel to files-only.
  panel.canChooseDirectories = true;
  panel.canChooseFiles = mode !== 'project';
  panel.allowsMultipleSelection = mode === 'files';
}

function readDrag(board, mode, mouseDown) {
  const changeCount = Number(board.changeCount);
  let paths = [];
  if (mode === 'capture' && mouseDown) {
    const classes = $.NSArray.arrayWithObject($.NSURL.class);
    const options = $.NSDictionary.dictionaryWithObjectForKey(
      $.NSNumber.numberWithBool(true), $.NSPasteboardURLReadingFileURLsOnlyKey,
    );
    const urls = board.readObjectsForClassesOptions(classes, options);
    if (urls && !urls.isNil()) paths = filePaths(urls);
    if (Number(board.changeCount) !== changeCount) paths = [];
  }
  return { changeCount, mouseDown, paths };
}

globalThis.run = function ([mode]) {
  if (mode === 'capture' || mode === 'status') {
    const board = $.NSPasteboard.pasteboardWithName($.NSPasteboardNameDrag);
    const mouseDown = (Number($.NSEvent.pressedMouseButtons) & 1) !== 0;
    return JSON.stringify(readDrag(board, mode, mouseDown));
  }
  if (!['project', 'html', 'files'].includes(mode)) throw Error('Unknown file selection mode.');
  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  const panel = $.NSOpenPanel.openPanel;
  configurePicker(panel, mode);
  app.activateIgnoringOtherApps(true);
  const confirmed = Number(panel.runModal) === Number($.NSModalResponseOK);
  return JSON.stringify(confirmed ? filePaths(panel.URLs) : []);
};

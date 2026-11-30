// Piko's interface icons: free MIT pixelarticons (24×24 grid), bundled at build time as inline
// data URLs. Only this static allowlist is ever rendered; no SVG markup is parsed at runtime.
import add from 'pixelarticons/svg/plus.svg?inline';
import back from 'pixelarticons/svg/arrow-left.svg?inline';
import caretDown from 'pixelarticons/svg/chevron-down.svg?inline';
import caretRight from 'pixelarticons/svg/chevron-right.svg?inline';
import check from 'pixelarticons/svg/check.svg?inline';
import close from 'pixelarticons/svg/close.svg?inline';
import copy from 'pixelarticons/svg/copy.svg?inline';
import conversations from 'pixelarticons/svg/message.svg?inline';
import down from 'pixelarticons/svg/arrow-down.svg?inline';
import download from 'pixelarticons/svg/download.svg?inline';
import error from 'pixelarticons/svg/square-alert.svg?inline';
import exit from 'pixelarticons/svg/logout.svg?inline';
import external from 'pixelarticons/svg/external-link.svg?inline';
import frames from 'pixelarticons/svg/video.svg?inline';
import grid from 'pixelarticons/svg/grid-3x3.svg?inline';
import link from 'pixelarticons/svg/link.svg?inline';
import loading from 'pixelarticons/svg/loader.svg?inline';
import more from 'pixelarticons/svg/more-vertical.svg?inline';
import next from 'pixelarticons/svg/arrow-right.svg?inline';
import off from 'pixelarticons/svg/circle.svg?inline';
import pick from 'pixelarticons/svg/target.svg?inline';
import refresh from 'pixelarticons/svg/reload.svg?inline';
import region from 'pixelarticons/svg/crop.svg?inline';
import search from 'pixelarticons/svg/search.svg?inline';
import settings from 'pixelarticons/svg/settings-cog.svg?inline';
import shot from 'pixelarticons/svg/camera.svg?inline';
import stop from 'pixelarticons/svg/stop-solid.svg?inline';
import terminal from 'pixelarticons/svg/terminal.svg?inline';
import unlink from 'pixelarticons/svg/unlink.svg?inline';
import warning from 'pixelarticons/svg/warning-diamond.svg?inline';

export const ICONS = Object.freeze({
  add,
  back,
  'caret-down': caretDown,
  'caret-right': caretRight,
  check,
  close,
  copy,
  conversations,
  down,
  download,
  error,
  exit,
  external,
  frames,
  grid,
  link,
  loading,
  more,
  next,
  off,
  pick,
  refresh,
  region,
  search,
  settings,
  shot,
  stop,
  terminal,
  unlink,
  warning,
});

// A CSS url() for an allowlisted icon only; anything else draws nothing.
function isIcon(name: string): name is keyof typeof ICONS {
  return Object.hasOwn(ICONS, name);
}
export function iconUrl(name: string) {
  const url = isIcon(name) ? ICONS[name] : null;
  return typeof url === 'string' && url.startsWith('data:image/svg+xml')
    ? `url("${url.replaceAll('"', '%22')}")`
    : null;
}

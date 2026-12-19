const control = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u;
const windows = /^(?:[a-z]:[\\/]|\\\\|\/\/[^/])/iu;

export function pathKey(path: string, base = path) {
  return windows.test(base) ? path.replace(/\\/g, "/").toLowerCase() : path;
}

function withSeparator(path: string) {
  return path.replace(windows.test(path) ? /[\\/]+$/u : /\/+$/u, "") + "/";
}

export const under = (root: string, path: string) => [withSeparator(root), path].join("");

export function singleLinePath(path: string) {
  return Boolean(path) && !control.test(path);
}

export function pathLabel(path: string) {
  if (!control.test(path) && !/(?:^|\/)[\s"]|\s(?:\/|$)/u.test(path)) return path;
  return JSON.stringify(path).replace(/[\x7f-\x9f\u2028\u2029]/gu, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function mentionPath(path: string, cwd: string | null) {
  let relative = path;
  if (cwd) {
    const base = withSeparator(cwd);
    if (pathKey(path.slice(0, base.length)) === pathKey(base)) relative = path.slice(base.length) || ".";
    else if (pathKey(path + "/") === pathKey(base)) relative = ".";
  }
  return singleLinePath(relative) ? relative : null;
}

// Download a file of a machine through the browser (the Code view's menus): its saved bytes,
// under its own name. The hub's fs/raw with download=1 says "attachment" with the name, so a
// text file is saved, not shown.
//
// The page fetches the bytes itself and hands them to the browser to save: the session cookie is
// SameSite=Strict, and Chrome on Android gives a plain download link to its download manager,
// which asks the hub again without that cookie and got 401 ({"error":"unauthorized"} on screen).

import type { MouseEvent } from 'react';
import { fsRawUrl } from '../api';
import { toast } from '../components/Toast';

/** The hub serves at most this much from fs/raw (internal/machine MaxFileBytes). */
export const MAX_DOWNLOAD = 20 * 1024 * 1024;

/** The URL that saves the file instead of showing it. */
export const downloadUrl = (machineId: string, path: string) => `${fsRawUrl(machineId, path)}&download=1`;

/** Saves what is at url under name: a hub URL is fetched with the login first. */
export async function saveFile(url: string, name: string): Promise<void> {
  let href = url;
  let made = false;
  if (!/^(data|blob):/.test(url)) {
    const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(j.error || `the hub answered ${res.status}`);
    }
    href = URL.createObjectURL(await res.blob());
    made = true;
  }
  const a = document.createElement('a');
  a.href = href;
  a.download = name || 'download';
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  if (made) window.setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

/** saveFile, with a toast when it fails. */
export function saveFileOrSay(url: string, name: string) {
  saveFile(url, name).catch((err: unknown) => toast.error(`Could not download ${name}: ${err instanceof Error ? err.message : String(err)}`));
}

/** For a download link (<a href download>): saved through saveFile, not by the browser's own request. */
export function onDownloadClick(e: MouseEvent<HTMLAnchorElement>) {
  e.preventDefault();
  const a = e.currentTarget;
  saveFileOrSay(a.getAttribute('href') ?? '', a.getAttribute('download') || 'download');
}

export function downloadMachineFile(machineId: string, path: string) {
  saveFileOrSay(downloadUrl(machineId, path), path.split('/').pop() || 'download');
}

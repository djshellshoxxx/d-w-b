import { safeSession } from './core/session.js';

export const workspaceTarget = (kind, session) => `daewaeb-${safeSession(session)}-${kind}`;

/** Focus a live workspace without navigating its document or restarting its engine. */
export function openWorkspace(href, target, host = window) {
  const url = new URL(href, host.location.href);
  if (url.origin !== host.location.origin) return false;
  try {
    const view = host.name === target ? host : host.open('', target);
    if (!view || view.closed) return false;
    if (view.location.href === 'about:blank') view.location.replace(url.href);
    else {
      const current = new URL(view.location.href);
      if (current.origin !== url.origin || current.pathname !== url.pathname
        || safeSession(current.searchParams.get('session') || 'main') !== safeSession(url.searchParams.get('session') || 'main')) return false;
    }
    view.focus();
    return true;
  } catch {
    return false;
  }
}

export function bindWorkspaceLink(link, kind, session, onBlocked = () => {}) {
  const url = new URL(`../${kind}/`, location.href);
  url.searchParams.set('session', safeSession(session));
  link.href = url.href;
  link.target = workspaceTarget(kind, session);
  // These are same-origin application pages. The click handler prevents normal
  // named-target navigation, which would reload an already running workspace.
  link.rel = 'opener';
  link.addEventListener('click', event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!openWorkspace(link.href, link.target)) onBlocked('The workspace could not be focused. Switch to its existing tab, or open this link in a new tab.');
  });
}

import { homedir } from 'node:os';

/**
 * A path, or text holding paths, for the conversation: the home folder's name is usually the user's own, so it is
 * written as %USERPROFILE% on Windows (File Explorer opens that as typed) and ~ elsewhere.
 */
export function showPath(text: string, home: string = homedir(), platform: NodeJS.Platform = process.platform): string {
  const win = platform === 'win32';
  // Followed by a separator, a quote, a space or the end, so "C:\Users\sam" does not match inside "C:\Users\samantha".
  const own = new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`, win ? 'gi' : 'g');
  return text.replace(own, () => (win ? '%USERPROFILE%' : '~'));
}

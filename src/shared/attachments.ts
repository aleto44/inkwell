// Which attachments may open in a tab. The app and the server both use this list.

/**
 * Pictures and PDFs, which can't run anything of the sender's in the app. Everything else is saved as a file instead:
 * a tab the app opens belongs to the app, so a script in it (an SVG picture can hold one) could read your mail.
 */
const OPENS = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'application/pdf']);

export const opensInTab = (mimeType: string): boolean => OPENS.has(mimeType.toLowerCase());

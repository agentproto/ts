/** Anything but a line break and the printable characters is written out: control characters, terminal sequences, invisible and direction marks, lone surrogates. */
const UNPRINTABLE = /\udb40[\udc00-\udfff]|\ud834[\udd73-\udd7a]|[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2000-\u200f\u2800\u2028-\u202f\u205f-\u206f\u3000\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g
/** Each UTF-16 unit as `\\uXXXX`, which JSON reads back. */
export const escapeUnits = (text: string): string => text.split("").map(u => `\\u${u.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")
export const plain = (text: string): string => text.replace(UNPRINTABLE, escapeUnits)

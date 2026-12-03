const PUBLIC_REPLY_PREFIX = '[catsco_final_reply]';

export const PUBLIC_REPLY_HINT = `Write the final answer to this CatsCo conversation directly in the assistant response. When the reply contains only the final user-facing text, start it with ${PUBLIC_REPLY_PREFIX} on its own line. Omit the marker from commentary, internal text, and tool calls.`;

export interface ReplyPreview {
  append(text: string): void;
  complete(): void;
  discard(): void;
}

export function removePublicReplyPrefix(text: string): string {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(PUBLIC_REPLY_PREFIX)) return text;
  return trimmed.slice(PUBLIC_REPLY_PREFIX.length).trimStart();
}

export function publicReplyDeltas(publish: (text: string) => void): (chunk: string) => void {
  let header = '';
  let awaitingHeader = true;
  let blocked = false;
  return chunk => {
    if (blocked || !chunk) return;
    if (awaitingHeader) {
      header = (header + chunk).trimStart();
      if (PUBLIC_REPLY_PREFIX.startsWith(header)) return;
      const newline = /^\r?\n/.exec(header.slice(PUBLIC_REPLY_PREFIX.length));
      if (!header.startsWith(PUBLIC_REPLY_PREFIX) || !newline) {
        if (header === `${PUBLIC_REPLY_PREFIX}\r`) return;
        blocked = true;
        return;
      }
      chunk = header.slice(PUBLIC_REPLY_PREFIX.length + newline[0].length);
      header = '';
      awaitingHeader = false;
    }
    // Internal runtime annotations use bracketed markers. Stop previewing at
    // the first possible marker, including when it is split across chunks.
    // The complete reply still goes through the normal durable sanitizers.
    const boundary = chunk.search(/[\[［<]/);
    if (boundary !== -1) {
      chunk = chunk.slice(0, boundary);
      blocked = true;
    }
    if (chunk) publish(chunk);
  };
}

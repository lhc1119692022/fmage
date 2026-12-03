// Git installations use the source tree directly. Read only the chosen skill,
// applying the same Desktop wording and invocation policy as the offline builder.
import { readFile } from 'node:fs/promises';

const readText = async (path, signal) => (await readFile(new URL(path, import.meta.url), {
  encoding: 'utf8', signal,
})).replaceAll('\r\n', '\n');

export async function sourceContent(name, document, signal) {
  const header = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(document);
  if (!header) throw new Error(`Missing skill frontmatter: ${name}`);
  const replacements = JSON.parse(await readText('./skill-text/replacements.json', signal));
  let body = document.slice(header[0].length).replaceAll('\r\n', '\n');
  for (const [from, to] of replacements) body = body.replaceAll(from, () => to);
  if (name === 'fmage-image-regression') body = await readText('./skill-text/image-regression.md', signal);
  let prelude = await readText('./skill-text/prelude.md', signal) + '\n';
  try {
    prelude += await readText(`./skill-annotations/${name}.md`, signal) + '\n';
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return '\n' + prelude + body;
}

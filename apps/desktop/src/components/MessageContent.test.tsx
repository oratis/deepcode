import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MessageContent } from './MessageContent.js';

const render = (text: string): string => renderToStaticMarkup(<MessageContent text={text} />);

describe('assistant message content', () => {
  it('renders prose, headings, inline code and bold text with semantic elements', () => {
    const html = render('# Result\n\nUpdated **the `config` value**.\nStill readable.');
    expect(html).toContain('<h1>Result</h1>');
    expect(html).toContain('<strong>the <code>config</code> value</strong>');
    expect(html).toContain('Still readable.</p>');
  });

  it('separates ordered and unordered lists and preserves ordered start', () => {
    const html = render('- Read\n- Edit\n\n3. Verify\n4. Build');
    expect(html).toContain('<ul><li>Read</li><li>Edit</li></ul>');
    expect(html).toContain('<ol start="3"><li>Verify</li><li>Build</li></ol>');
  });

  it('preserves code whitespace without interpreting Markdown inside it', () => {
    const html = render('```ts\n  const text = "**literal**";\n\n  return text;\n```\nDone.');
    expect(html).toContain('message-code-language">ts</div>');
    expect(html).toContain(
      '<pre><code>  const text = &quot;**literal**&quot;;\n\n  return text;</code></pre>',
    );
    expect(html).toContain('<p>Done.</p>');
    expect(html).not.toContain('<strong>');
  });

  it('shows incomplete streaming fences and unmatched inline markers as text', () => {
    expect(render('```js\nconst partial = 1;')).toContain(
      '<pre><code>const partial = 1;</code></pre>',
    );
    expect(render('Still **writing `a')).toContain('<p>Still **writing `a</p>');
    expect(render('```')).toContain('<pre><code></code></pre>');
  });

  it('does not close a long fence with a shorter or different marker', () => {
    const html = render('````text\n```\n~~~\nvalue\n````\nAfter');
    expect(html).toContain('<pre><code>```\n~~~\nvalue</code></pre>');
    expect(html).toContain('<p>After</p>');
    expect(render('~~~\nhello\n~~~')).toContain('<pre><code>hello</code></pre>');
  });

  it('escapes raw HTML in prose, inline code, code and language labels', () => {
    const html = render(
      '<img src=x onerror=alert(1)>\n\n`<script>bad()</script>`\n\n```<svg/onload=bad()>\n<script>bad()</script>\n```',
    );
    expect(html).not.toMatch(/<(?:img|script|svg)(?:\s|>)/);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;script&gt;bad()&lt;/script&gt;');
    expect(html).toContain('&lt;svg/onload=bad()&gt;');
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,<b>x</b>',
    'file:///etc/passwd',
    'vscode://open?x=1',
    'deepcode://run',
    '/etc/passwd',
    '//evil.test/x',
    'https://google.com@evil.test/',
    'https://user:pass@evil.test/',
  ])('leaves %s as text', (target) => {
    const html = render(`[click](${target}) and ${target}`);
    expect(html).not.toMatch(/<a [^>]*href="(?!https:\/\/google\.com")/);
    expect(html).toContain('[click](');
  });

  it('links to web addresses and always names the host behind a label', () => {
    const html = render(
      '[docs](https://example.com/a_(b)) [https://bank.test](https://evil.test/x) https://example.com/y.',
    );
    expect(html).toContain('href="https://example.com/a_(b)"');
    expect(html).toContain('docs<span class="message-link-host"> (example.com)</span>');
    expect(html).toContain('https://bank.test<span class="message-link-host"> (evil.test)</span>');
    expect(html).toContain('>https://example.com/y</a>.');
    // A look-alike host shows as what it is.
    expect(render('[apple](https://\u0430pple.com)')).toContain('(xn--pple-43d.com)');
    expect(render('见https://example.com/x。然后')).toContain('>https://example.com/x</a>。然后');
  });

  it('never loads an image', () => {
    const html = render('![chart](https://example.com/x.png)');
    expect(html).not.toContain('<img');
    expect(html).toContain('chart<span class="message-link-host"> (example.com)</span>');
  });

  it('renders tables with alignment, code and escaped bars', () => {
    const html = render('| Name | Size |\n|:--|--:|\n| `a|b` | 1 \\| 2 |\n| only |\n\nAfter');
    expect(html).toContain('<th style="text-align:left">Name</th>');
    expect(html).toContain('<td style="text-align:right">1 | 2</td>');
    expect(html).toContain('<code>a|b</code>');
    expect(html).toContain('<td style="text-align:left">only</td><td style="text-align:right">');
    expect(html).toContain('<p>After</p>');
    expect(render('a | b\nnot a table')).toContain('<p>a | b\nnot a table</p>');
  });

  it('nests lists and keeps what belongs to an item inside it', () => {
    expect(render('1. One\n   - a\n     - b\n2. Two')).toContain(
      '<ol start="1"><li>One<ul><li>a<ul><li>b</li></ul></li></ul></li><li>Two</li></ol>',
    );
    expect(render('1. One\n  - two spaces\n\n2. Two')).toContain(
      '<li>One<ul><li>two spaces</li></ul></li><li>Two</li></ol>',
    );
    const html = render('- Run\n\n  ```sh\n  npm test\n  ```\n- [x] Done\n- [ ] Open');
    expect(html).toContain('<li>Run<div class="message-code-block">');
    expect(html).toContain('<code>npm test</code></pre></div></li>');
    expect(html).toContain('<li>☑ Done</li><li>☐ Open</li>');
  });

  it('renders quotes, rules, emphasis and strikethrough', () => {
    expect(render('> a\n> - b\n\n---\n\n*soft* and ~~gone~~, 这是*重点*内容')).toContain(
      '<blockquote><p>a</p><ul><li>b</li></ul></blockquote><hr/><p><em>soft</em> and <del>gone</del>, 这是<em>重点</em>内容</p>',
    );
  });

  it('leaves names, globs and sums alone', () => {
    for (const text of ['snake_case_name', '__init__.py', '2 * 3 * 4', 'src/*.ts and lib/*.ts'])
      expect(render(text)).toBe(`<div class="message-content"><p>${text}</p></div>`);
  });

  it('stays fast on input made to be slow', () => {
    const started = Date.now();
    for (const piece of ['`', '*', '**a', '[', '[a](', '> ', '- ', '|', '_a ', 'http://', '~~x '])
      render(piece.repeat(20_000));
    render(Array.from({ length: 2_000 }, (_, i) => `${' '.repeat(i)}- x`).join('\n'));
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('normalizes line endings and accepts empty content', () => {
    expect(render('First\r\n\r\nSecond')).toContain('<p>First</p><p>Second</p>');
    expect(render('')).toBe('<div class="message-content"></div>');
  });
});

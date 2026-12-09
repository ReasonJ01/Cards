import { test } from 'node:test';
import assert from 'node:assert/strict';
import { esc, md } from '../public/markdown.js';

test('existing formatting is unchanged', () => {
  assert.equal(md('**bold** and *italic* and `code`'), '<b>bold</b> and <i>italic</i> and <code>code</code>');
  assert.equal(md('line one\nline two'), 'line one<br>line two');
  assert.equal(md('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.equal(esc('a & "b"'), 'a &amp; &quot;b&quot;');
});

test('https and same-origin images render on the front of a card', () => {
  const html = md('What is this?\n![A map of Roman Britain](https://upload.wikimedia.org/w/index.php?title=Map.png&x=1)');
  assert.match(html, /What is this\?<br><img class="card-img" src="https:\/\/upload\.wikimedia\.org\/w\/index\.php\?title=Map\.png&amp;x=1" alt="A map of Roman Britain"/);
  assert.match(md('![diagram](/images/bonding.png)'), /<img class="card-img" src="\/images\/bonding\.png" alt="diagram"/);
  assert.match(md('![a](https://e.test/a.png) ![b](https://e.test/b.png)'), /a\.png.*b\.png/);
});

test('unsafe or non-https image URLs stay literal text', () => {
  for (const url of ['http://e.test/a.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'data:text/html,<script>x</script>', '//e.test/a.png', 'https://e.test/a".png']) {
    const html = md(`![x](${url})`);
    assert.doesNotMatch(html, /<img/, url);
  }
});

test('alt text cannot break out of the img tag', () => {
  const html = md('![a" onerror="alert(1)](https://e.test/a.png)');
  assert.match(html, /<img [^>]*alt="a&quot; onerror=&quot;alert\(1\)"/);
  assert.doesNotMatch(html, /onerror="alert/);
  assert.doesNotMatch(md('![<b>x</b>](https://e.test/a.png)'), /<b>x<\/b>/);
});

import { expect, test, type Page } from "@playwright/test";

type Transforms = typeof import("../src/lib/transform");

/** Run a transform in the page: the HTML one needs the browser's parser. */
async function run(page: Page, name: keyof Transforms, inputs: string[]): Promise<string[]> {
  if (page.url() === "about:blank") await page.goto("/");
  return page.evaluate(
    async ([fn, texts]) => {
      const path = "/src/lib/transform.ts";
      const lib = (await import(/* @vite-ignore */ path)) as Transforms;
      return (texts as string[]).map((t) => lib[fn as keyof Transforms](t));
    },
    [name, inputs] as const,
  );
}

async function check(page: Page, name: keyof Transforms, cases: [input: string, output: string][]) {
  expect(await run(page, name, cases.map(([input]) => input))).toEqual(cases.map(([, output]) => output));
}

test("text transforms", async ({ page }) => {
  await check(page, "trimText", [
    ["\n  a  \n    b\t\n\n", "a\n    b"],
    ["　全角　", "全角"],
    ["   ", ""],
  ]);
  await check(page, "joinLines", [
    ["one\ntwo\n  three  ", "one two three"],
    ["first\nline\n\n \nnext\nline", "first line\n\nnext line"],
    ["明天开会\n讨论预算", "明天开会讨论预算"],
    ["使用\nMovo", "使用 Movo"],
    ["你好，\nMovo", "你好，Movo"],
    ["𠮷\n野家", "𠮷野家"],
    ["한국\n어", "한국 어"],
    ["Steps\nto take:\n- one\n  more\n- two\n10. ten", "Steps to take:\n- one more\n- two\n10. ten"],
    ["\n\n", ""],
  ]);
  await check(page, "titleCase", [["hello WORLD don't 3d élan 中文", "Hello World Don't 3D Élan 中文"]]);
});

test("HTML becomes Markdown", async ({ page }) => {
  await check(page, "htmlToMarkdown", [
    ["<h1>Big <b>title</b></h1><p>one\n  two</p><hr><p>x<br>y</p>", "# Big title\n\none two\n\n---\n\nx  \ny"],
    ["<p>a<b> bold </b>b <i>it</i> <b><i>both</i></b> <s>no</s> <code>x`y</code></p>", "a **bold** b *it* ***both*** ~~no~~ ``x`y``"],
    ["<b>a</b><strong>b</strong>", "**ab**"],
    ["one<br><br>two", "one\n\ntwo"],
    // Google Docs: a neutral <b> around everything, weight and style on spans.
    ['<b style="font-weight:normal"><p><span style="font-weight:700">B</span><span style="font-style:italic"> i</span></p></b>', "**B** *i*"],
    ["<ul><li>a<ul><li>b</li></ul></li><li><p>c</p><p>d</p></li></ul>", "- a\n  - b\n- c\n\n  d"],
    ["<ul><li>a</li><ul><li>b</li></ul><li>c</li></ul>", "- a\n  - b\n- c"],
    ['<ol start="9"><li>a</li><li>b<ol><li>c</li></ol></li></ol>', "9. a\n10. b\n    1. c"],
    ['<ul><li><input type="checkbox" checked>done</li><li><input type="checkbox">todo</li></ul>', "- [x] done\n- [ ] todo"],
    ["<blockquote><p>a</p><p>b</p></blockquote>", "> a\n>\n> b"],
    ['<pre><code class="language-js">if (a) {\n  b*c\n}\n</code></pre>', "```js\nif (a) {\n  b*c\n}\n```"],
    ["<pre>```</pre>", "````\n```\n````"],
    // VS Code
    ['<div style="font-family:Consolas;white-space: pre;"><div><span>a</span></div><br><div>  b</div></div>', "```\na\n\n  b\n```"],
    ["<table><tr><th>A</th><th>B</th></tr><tr><td>1|2</td><td><p>x</p><p>y</p></td></tr></table>", "| A | B |\n| --- | --- |\n| 1\\|2 | x y |"],
    ['<table><tr><td colspan="2">A</td></tr><tr><td>1</td><td>2</td></tr></table>', "| A |  |\n| --- | --- |\n| 1 | 2 |"],
    ["<table><tr><td><p>only</p><p>layout</p></td></tr></table>", "only\n\nlayout"],
  ]);
});

test("HTML links, images and plain text stay safe and readable", async ({ page }) => {
  await check(page, "htmlToMarkdown", [
    ['<a href="https://a.example/x_(y)">t</a> <a href="https://a.example/">https://a.example/</a>', "[t](https://a.example/x_%28y%29) https://a.example/"],
    ['<a href="javascript:alert(1)">run</a> <a href="#top">top</a>', "run top"],
    ['<img src="https://a.example/i.png" alt="pic"> <img src="data:image/png;base64,AAAA" alt="inline">', "![pic](https://a.example/i.png) inline"],
    ["<p>1. not a list</p><p># nor this</p><p>- nor that</p>", "1\\. not a list\n\n\\# nor this\n\n\\- nor that"],
    ["<p>snake_case _x_ 2 * 3 *y* C:\\Users [1] a &lt; b &lt;b&gt;</p>", "snake_case \\_x\\_ 2 * 3 \\*y\\* C:\\Users [1] a < b \\<b>"],
    ["<style>p{}</style><script>window.hacked = 1</script><p>ok</p><p style='display:none'>no</p>", "ok"],
    ["<html><body><!--StartFragment--><p>f</p><!--EndFragment--></body></html>", "f"],
    ['<img src="data:image/png;base64,AAAA">', ""],
    ["", ""],
  ]);
  expect(await page.evaluate(() => "hacked" in window)).toBe(false);
  // A long run of brackets used to take seconds.
  const started = Date.now();
  const brackets = "[".repeat(200_000);
  expect(await run(page, "htmlToMarkdown", [brackets])).toEqual([brackets]);
  expect(Date.now() - started).toBeLessThan(3000);
});

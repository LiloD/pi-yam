# vendor

从前端库里直接拷出来的文件，版本固定，没有构建步骤，`yam web` 直接当静态资源发出去。

| 文件 | 来源 | 版本 | 许可 |
|---|---|---|---|
| `marked.esm.js` | [marked](https://github.com/markedjs/marked) | 18.4.0 | MIT，见 `LICENSE-marked.txt` |
| `highlight.min.js` | [@highlightjs/cdn-assets](https://github.com/highlightjs/cdn-assets) | 11.12.0 | BSD-3-Clause，见 `LICENSE-highlightjs.txt` |
| `highlight.css` | 同上，`styles/github-dark.min.css` | 11.12.0 | 同上 |

更新方式（在任意临时目录里跑）：

```bash
npm pack marked@<版本> --registry=https://registry.npmjs.org
npm pack @highlightjs/cdn-assets@<版本> --registry=https://registry.npmjs.org
tar -xf marked-*.tgz -C m
tar -xf highlightjs-*.tgz -C h
cp m/package/lib/marked.esm.js        <repo>/src/web/public/vendor/marked.esm.js
cp h/package/highlight.min.js         <repo>/src/web/public/vendor/highlight.min.js
cp h/package/styles/github-dark.min.css <repo>/src/web/public/vendor/highlight.css
```

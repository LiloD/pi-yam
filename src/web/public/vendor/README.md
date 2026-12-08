# vendor

从前端库里直接拷出来的文件，版本固定，没有构建步骤，`yam web` 直接当静态资源发出去。

| 文件 | 来源 | 版本 | 许可 |
|---|---|---|---|
| `marked.esm.js` | [marked](https://github.com/markedjs/marked) | 18.4.0 | MIT，见 `LICENSE-marked.txt` |
| `highlight.min.js` | [@highlightjs/cdn-assets](https://github.com/highlightjs/cdn-assets) | 11.12.0 | BSD-3-Clause，见 `LICENSE-highlightjs.txt` |
| `highlight.css` | 同上，`styles/github-dark.min.css` | 11.12.0 | 同上 |
| `codemirror.min.js` | [CodeMirror 5](https://github.com/codemirror/codemirror5)，cdnjs 上的压缩版 | 5.65.18 | MIT，见 `LICENSE-codemirror.txt` |
| `codemirror.min.css` | 同上 | 5.65.18 | 同上 |
| `codemirror-mode-yaml.js` | [npm 包](https://www.npmjs.com/package/codemirror) 里的 `mode/yaml/yaml.js` | 5.65.18 | 同上 |
| `codemirror-addon-closebrackets.js` | 同上，`addon/edit/closebrackets.js` | 5.65.18 | 同上 |
| `codemirror-addon-matchbrackets.js` | 同上，`addon/edit/matchbrackets.js` | 5.65.18 | 同上 |
| `codemirror-addon-active-line.js` | 同上，`addon/selection/active-line.js` | 5.65.18 | 同上 |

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

CodeMirror 5 没有官方打包好的单文件，`lib/codemirror.js` 只有未压缩版；压缩版从 cdnjs 取，mode 和 addon 因为很小就直接用 npm 包里的原文件：

```bash
npm pack codemirror@5.65.18 --registry=https://registry.npmjs.org
tar -xf codemirror-*.tgz -C c
curl -fsSL -o codemirror.min.js  https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.18/codemirror.min.js
curl -fsSL -o codemirror.min.css https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.18/codemirror.min.css
cp c/package/mode/yaml/yaml.js                          <repo>/src/web/public/vendor/codemirror-mode-yaml.js
cp c/package/addon/edit/closebrackets.js                <repo>/src/web/public/vendor/codemirror-addon-closebrackets.js
cp c/package/addon/edit/matchbrackets.js                <repo>/src/web/public/vendor/codemirror-addon-matchbrackets.js
cp c/package/addon/selection/active-line.js             <repo>/src/web/public/vendor/codemirror-addon-active-line.js
cp c/package/LICENSE                                    <repo>/src/web/public/vendor/LICENSE-codemirror.txt
```

# 公众号写稿与排版

- `AiNewsWriter.jsx` 负责正文、选图和图题。写稿时保留 `PHOTO:id` 占位符，预览和复制 HTML 由 `utils/newsArticlePreview.js` 使用当前选图解析。
- `WechatComposer.jsx` 和 `CanvasEditor.jsx` 负责排版。`docModel.js` 保留正文顺序、来源及布局，`articleMarkup.js` 负责清洗导入的 HTML。预览、复制到公众号和转给其他平台分别走独立出口。剪贴板对 SVG 等内容的兼容处理只作用于副本。
- `useNewsImageDownload(workspaceId)` 由写稿、排版共用。正文传预览 HTML 和 `indexArticlePhotoReferences` 解析器，排版传 `listLayoutPhotos(doc)`。图片包由 `utils/mediaDelivery.js` 懒加载，按正文顺序编号。重复位置共享读取，裁切图保留编辑后的像素。图库原图和 Word 共用 `utils/galleryOriginals.js` 批量刷新地址。
- `utils/manuscriptHandoff.js` 和 `layoutManuscriptTransfer.js` 在转稿前检查正文、图题和图像版本。不要从剪贴板 HTML 反推可编辑原稿。

在仓库根目录执行下面的离线检查。浏览器用例需要安装项目指定的 Chromium。

```sh
node --test apps/web/scripts/test-media-delivery.cjs
node apps/web/scripts/test-news-usability-browser.cjs image-pack
node apps/web/scripts/test-news-export-browser.cjs
```

完整交付流程见 [全媒体编辑与交付](../../../../docs/media-workflow.md)。

# MaMage 校园图库产品研究

2026-12-02 · 面向 MaMage 产品团队。产品比较依据下文所列产品的官方资料。MaMage 的代码核对和线上汇总见[本轮验收记录](../audits/20261202-product-and-ai.md)。

**编辑应能查到图注中人名的出处，也能在改正一次错认后找到需要复核的草稿。** 建议先选一个迎新相册，走通从部门供图、中文找图到公众号图注复核的流程。AI 可以先帮编辑找到候选图，涉及姓名、角色和动作的表述逐项核实。

## 调研事实

| 产品 | 官方文档记录的具体行为 |
| --- | --- |
| Immich | CLIP 支持用自由文本查找画面，元数据无需含有查询原词。高级筛选可指定相册、一张或多张人脸、日期范围。官方把查询语言列为选模型的条件，并列出多语言模型。文档未给出中文校园合影的命中率。[搜索与模型选择](https://docs.immich.app/features/searching/) |
| PhotoPrism | 单图的标签页区分自动识别和人工添加。移除该图的自动标签后可恢复。在标签总表改名会影响所有使用该标签的照片。单张合影认错人时，可以撤去那张脸的姓名，留空或改指他人。[单图编辑](https://docs.photoprism.app/user-guide/organize/edit/) · [标签操作范围](https://docs.photoprism.app/user-guide/organize/labels/) · [更正人物归属](https://docs.photoprism.app/user-guide/organize/people/#change-people-assignments) |
| Synology Photos | DSM 7.3 规格列出了用于接收照片和视频的公开征集链接。相册可单独配置共享权限，共享空间也可只对选定用户开放协作。[Synology Photos 技术规格](https://www.synology.com/en-eu/dsm/7.3/software_spec/synology_photos) |
| ResourceSpace | 在文档所述的投稿配置中，供稿人可先补齐素材字段，再送审。管理员从待办进入审核，也可把多份待审素材加入集合后批量批准。哪些用户可免审取决于用户组权限。[投稿与批量审核](https://www.resourcespace.com/knowledge-base/resourceadmin/user-contributions) |
| Adobe Lightroom | 桌面端导出时可选择加入 Content Credentials，选择包含创作者与编辑活动等信息，并选择附在文件中或发布到凭证云。这份记录覆盖图片的制作和编辑历史。[桌面端导出与凭证内容](https://helpx.adobe.com/lightroom/desktop/edit-photos/content-credentials-lightroom.html) |
| digiKam | 相似图检索可以限定相册和标签。结果以一张参考图为起点列出相似项，允许设置参考图的选择规则。图库管理员可只更新新增或变更图片的指纹。[相似图与重复图手册](https://docs.digikam.org/en/left_sidebar/similarity_view.html) |
| Adobe Experience Manager Assets | 单图的自动标签带模型置信分，编辑可移除某个自动标签，也可单独填写关键词。管理员可以定义层级标签和命名空间，维护部门共同使用的分类。[Assets 元数据与标签管理](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/assets/assets-view/metadata-assets-view) |
| Google Photos | 将短时间内拍摄的相似照片叠放，用户可以改选封面、拆开照片组，也可以只分享勾选项。当用户明确选择保留一张并删除其余照片时，才确认移入垃圾箱。[Android 照片堆叠与分享](https://support.google.com/photos/answer/14169846) |
| Apple 照片 | iPhone、iPad 的“重复项目”由用户确认合并。文档说明会合并较高画质与相关资料，其他副本进入“最近删除”。具体哪些校园业务字段应合并，仍需 MaMage 自己定义。[Apple 重复项目与恢复](https://support.apple.com/en-ie/104967) |
| Eagle | 导入文件时遇到重复提示，可以引用已有文件并将其加入另一个文件夹，也可以明确保留两个文件。前一种方式允许同一文件组织在多个文件夹里。[重复导入的处理方式](https://en.eagle.cool/support/article/notify-me-when-images-are-duplicated) |

同一个运动会建了两本相册时，可借鉴 digiKam 的范围选择，让编辑先选出这两本，再并排比较同一时刻的照片。应保留两个部门各自使用一张照片的业务关系。试点时可混放同一文件的副本、裁切版和同场连拍，分别记录每类被正确找出的数量、错分数量，以及编辑整理完两本相册所用时间。

Lightroom Classic 的辅助选片会展示主体清晰度、眼部清晰度等判断依据，并允许编辑更改选中或淘汰状态。对校园编辑来说，技术分接近的两张照片可能记录了不同的交棒或握手瞬间。MaMage 的候选版本在相似组里标出并列最高，只有分数严格较低且有删除权限的照片才可由快捷按钮勾选。已有推荐标记和未评分照片留给编辑逐张处理。[Lightroom Classic 辅助选片](https://helpx.adobe.com/lightroom-classic/desktop/organize-photos-in-lightroom-classic/assisted-culling.html)

Google Photos 将相似照片放进堆叠后，允许用户更改堆叠封面，分享时也可只分享选中的素材。MaMage 在手机相似组里把高分原因做成可展开的控件。只在已有质量分析给出维度、问题或理由时提供展开，点击评分可以核对“主体清晰”等原始判断，点击照片继续看大图。在当前筛选以外的照片可以另开相册并定位，原来的选片现场保留。[Google Photos 照片堆叠](https://support.google.com/photos/answer/14169846) · [Lightroom Classic 辅助选片](https://helpx.adobe.com/lightroom-classic/desktop/organize-photos-in-lightroom-classic/assisted-culling.html)

同一活动分成两个相册后，“整理显示顺序”“复制给另一个部门独立管理”和“合并重复文件”各有不同的验收标准。第一次试点可让编辑整理两本测试相册，记录整理完成时间、原图保留情况，以及复制后的人脸、图注、调色版本和供图限制是否仍可核对。对来源相同但已有不同人工图注的两张副本，保留两个相册内各自的记录，先把差异显示给有权查看两册的人。

IPTC 将作者、出版时采用的署名行、图注和无障碍替代文本设为不同字段。MaMage 的普通上传接口将登录用户写入 `photographer_id`。推文编辑可用这个账号联系供图人；给代传照片署名时，应以编辑核实的作者和供图单位为准。无障碍替代文本则取决于图片在当前页面的用途，例如选图按钮需要表达动作，稿件中的现场照片需要传达与报道相关的画面信息。[IPTC 照片元数据指南](https://www.iptc.org/std/photometadata/documentation/userguide/) · [W3C 图片替代文本决策树](https://www.w3.org/WAI/tutorials/images/decision-tree/)

### 中文横幅和投影文字

iPhone 照片的“实况文本”可以选取图中的一段文字或全文并复制。Google 相册的 Lens 也允许编辑选择要复制的词。校园编辑要引用舞台横幅的活动全名时，可以在原图旁核对文字，再把需要的部分粘进稿件。MaMage 已保存整段 OCR，第一步可以直接复用这份结果。按字定位到画面还需要识别结果保存文字框坐标。[Apple 实况文本指南](https://support.apple.com/en-gb/guide/iphone/iph37fdd714b/26/ios/26) · [Google 相册中使用 Lens](https://support.google.com/photos/answer/7539151?co=GENIE.Platform%3DAndroid&hl=en)

MaMage 的识图提示要求只摘录清楚的画面文字，横幅、屏幕和指示牌均可作为线索。现有结果只存文字。对于“找有青年论坛横幅的照片”，第一步可以把实际命中的短句呈现给编辑，让其对照原图。若要在横幅上画框，需有真实的识别坐标。PaddleOCR 的通用流程能分别输出文本、识别分数和多边形位置，适合用作同一批样本的对照。[MaMage 识图提示](../../apps/server/ai_function/ai_for_tags/ai_for_tags.js) · [PaddleOCR 输出字段](https://www.paddleocr.ai/latest/en/version3.x/pipeline_usage/OCR.html)

可从同一活动挑选远景横幅、倾斜投影、局部遮挡和无可读文字四类照片。先由两名编辑独立抄录可辨内容，再记录每种方案对活动名和日期的完整读对率、无字图误报数，以及编辑从搜索结果定位到原文的时间。按相册拆分开发与验收样本，同一照片的副本留在同一组。现有语义识图没有为每个词返回置信分，界面只显示实际保存的摘录。

## 用跨活动照片检验人物推荐

NIST 的一对多评测分别统计图库中有本人的查询和图库中没有本人的查询。后者需要计入把陌生人误配给已有档案的次数。Immich 的文档说明，相似距离和附近人脸数量都会影响能否形成一组。对校园图库，可以请两场活动的编辑分别确认出镜名单，先用第一场人物资料找第二场，再互换方向。把首次到场、只在合影里出现、已有其他活动参考照的人分开计数，同时记录补标和拆错组所需的编辑时间。具体阈值仍须用 MaMage 自己的向量和参考规则评估。[NIST 一对多识别评测](https://pages.nist.gov/frvt/html/frvt1N.html) · [Immich 人脸识别](https://docs.immich.app/features/facial-recognition/)

### 编辑怎样处理拿不准的人脸

Apple 照片允许在一个人物下逐张接受或拒绝新增建议。Lightroom Classic 在人物视图中让摄影师确认建议姓名，之后还可以修改已命名的分组。digiKam 另有忽略操作，方便用户处理无需编目的人脸。[Apple 照片人物核对](https://support.apple.com/en-asia/guide/photos/phtad9d981ab/mac) · [Lightroom Classic 人脸识别](https://helpx.adobe.com/lightroom-classic/desktop/organize-photos-in-lightroom-classic/face-recognition.html) · [digiKam 人物视图](https://docs.digikam.org/en/left_sidebar/people_view.html)

MaMage 的候选版本在合影的人脸详情里显示具体待核对原因，例如两个候选得分接近，或与人工参考照不一致。遇到曾被人工拆开的两人，编辑能辨认系统为何保留疑似状态。下一步可让编辑在同一屏查看本次合影与各候选的授权参考照，并提供“暂时跳过”。试点时分开统计每确认一张所需时间、跳过数和后来被纠正的归属数。跳过的照片继续等待证据。

## 图注署名和合成照片来源

IPTC 把创作者、发稿时要求展示的署名和权利声明分别记录。建议 MaMage 在供稿时把“谁上传了文件”和“版面应如何署名”作为两个问题。运动会照片由学院宣传员代传时，供图人可以选现有部门，摄影作者和署名文字留给编辑核实。若上线文件元数据导入，可用同一批分别含有、缺少或冲突署名的原片验收，逐项比较写稿、Word 导出和学院窗最后展示的名字。[IPTC 照片元数据用户指南](https://www.iptc.org/std/photometadata/documentation/userguide/)

合影救场会产生新的照片。内容凭证允许衍生文件引用来源素材，并记录编辑动作。建议先在内部合成记录中显示基底照片和实际采用的参考图，让编辑能逐一打开核对。若以后支持签名导出，可用原件、已签名导出件、导出后修改像素三份文件测试完整性验证。图注里的人名和活动事实仍由供稿与审核记录支撑。[Content Authenticity Initiative 的来源素材与验证说明](https://opensource.contentauthenticity.org/docs/getting-started/)

## 相册中的副本与原图

Lightroom Classic 的虚拟副本保存另一套调整，多个版本可以共用同一个原始文件。digiKam 的版本视图让编辑从派生图追溯原图和编辑步骤。MaMage 有独立的部门权限和删除操作。建议在编辑核对副本时呈现已有的来源相册和供图信息，并按当前查看权限决定能否打开原相册。验收可以从一张已导入、已标人脸的照片开始，跨部门复制后分别编辑图注、删除原记录，再验证目标相册能正常打开照片并清楚区分原供图部门和现管理部门。[Adobe 的照片与虚拟副本说明](https://helpx.adobe.com/dk/lightroom-classic/desktop/manage-catalogs-and-files/photos.html) · [digiKam 的版本视图](https://docs.digikam.org/en/right_sidebar/versions_view.html)

## 编辑用词和推荐标签

Lightroom Classic 允许为关键词维护上级和同义词，并单独选择导出时是否携带它们。Experience Manager Assets 允许编辑移除不合适的 AI 标签，也可以提高某个标签对当前素材的检索权重。两者给校园图库的启发是把“换个说法搜同一活动”和“编辑选定这张照片”分别记录。院系简称可以在查询时展开，单图被标为“推荐”则应能追溯到该图的实际标签。[Lightroom Classic 关键词与导出选项](https://helpx.adobe.com/in/lightroom-classic/desktop/organize-photos-in-lightroom-classic/keywords.html) · [Experience Manager Assets 智能标签审核](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/assets/manage/smart-tags)

试点可从编辑实际用过的十组院系名称或活动别称开始。每组保留原查询和应找到的照片，比较启用别称前后的前五张结果，并检查其他院系是否出现无关命中。另用带有“推荐”“不推荐”“合影花絮”的照片验收封面选择，逐张核对编辑能否从结果返回原相册。这样的测试可以分别发现词表覆盖不足和筛选条件过宽。

## 活动主办方怎样把选片意见交还给编辑

Pixieset 允许同一组相片建立多份选片清单。客户可以给单张照片留下修改意见，摄影师能查看清单、导出文件名，或者把选择复制到新集合。单张备注仅对填写者和摄影师可见。Immich 的内部相册支持查看者和编辑者，公开链接则单独设置有效期和允许执行的操作。[Pixieset 选片清单](https://help.pixieset.com/hc/en-us/articles/115003733131-Using-favorite-lists-for-client-proofing) · [备注可见范围](https://help.pixieset.com/hc/en-us/articles/115003733191-Allowing-clients-to-add-notes-on-favorite-photos) · [摄影师查看与导出](https://help.pixieset.com/hc/en-us/articles/115002991071-How-can-I-review-my-client-s-Favorite-Activity) · [Immich 分享设置](https://docs.immich.app/features/sharing/)

MaMage 已能用中转站取一组图、在授权相册间复制，再生成公开分享。一次活动若由主办方挑封面、编辑挑正文配图，可以试用两份按用途命名的选片清单。每条意见关联稳定的照片编号，重新打开时复核共享范围。在这样的小试点里，AI 可以把多条意见按照片归并，保留原话和定位入口，由编辑确认冲突意见。用真实交接记录“靠截图重新辨认照片”的次数、从收到清单到定稿的时间，以及汇总是否漏掉原意。此功能尚未实现。

## 让编辑看清智能文件夹的筛选条件

Apple 照片允许把一组明确条件保存为智能相簿，之后自动显示满足条件的照片和视频。digiKam 可以让本地语言模型将自然语言转换成高级搜索条件，用户可以检查和编辑条件，并再次使用保存的查询。[Apple 智能相簿说明](https://support.apple.com/en-ie/guide/photos/pht6d60ca71/mac) [digiKam 搜索说明](https://docs.digikam.org/en/left_sidebar/search_view.html)

MaMage 可以先试一个低成本场景。编辑输入“找 2024 年新生报到的相册”，AI 给出“活动年份 2024”和“相册名称含报到”的可修改条件，把无法从现有字段判定的“新生”标出来让编辑确认。由现有相册查询执行，结果继续遵守当前小组和共享授权。试点可记录两项指标，分别是编辑改了哪个条件，以及最终选用的相册是否出现在前十条。本轮已统一现有智能文件夹的数据读取，自然语言生成条件属于待验证方案。

## 让编辑分清检索条件和中断原因

Apple 照片支持按标题、图注、关键词、日期和图中文字查找，也可在输入时组合地点和月份等建议。Lightroom 网页版把关键词检索和明确的筛选条件放在同一流程里，例如只看照片、只看视频、按星级和旗标筛选。这两份产品说明没有提供校园图库上的命中率。[Apple 照片搜索](https://support.apple.com/en-mide/guide/photos/pht64de33e5a/mac) · [Lightroom 网页版搜索与筛选](https://helpx.adobe.com/lightroom/web/create-albums-and-organize-photos/add-and-organize-photos/search-and-filter-photos.html)

MaMage 的三个检索入口现在复用同一组条件标签，编辑可以核对当前采用的是条件匹配、AI 解析还是视觉核验。验收时应分别记录真正返回零张、只完成部分视觉核验、请求中断和权限变化。测重复搜索时，还要区分用户换了条件和用户只是重试同一页，否则会高估检索失败次数。

## 上传完成后，编辑什么时候能搜到照片

Ente 在移动端设置里显示索引进度，桌面搜索栏也可能显示进度。PhotoPrism 允许选择子文件夹重新索引，并明确保留人工输入的标签、人物、标题和图注。两者给编辑提供了不同层次的反馈。前者回答“什么时候可以搜”，后者回答“重新处理会不会改掉我已经整理的内容”。[Ente 机器学习和索引](https://help-content.ente.io/help/photos/features/search-and-discovery/machine-learning) · [PhotoPrism 重新索引说明](https://docs.photoprism.app/user-guide/library/originals/)

MaMage 候选版已在相册内的画面内容检索接入待分析数量。刚上传一组会场照片、检索没有命中时，编辑能看到本相册可见照片总数和其中排队或正在进行画面分析的张数，可用原条件重新检索。隔离数据库验证了获分享相册和仅限本人照片两种权限；手机与桌面验证了处理完成后重新检索能出现结果。人脸核对、视频分析和逐字 OCR 各有自己的处理过程。接下来的试点可记录从上传到第一次成功找到横幅照片要多久，以及查看进度后是否仍重复上传。

## 智能文件夹里的检索范围

Lightroom Classic 和 Mac 版“照片”都允许用条件定义动态集合，素材满足条件后会自动进入视图。MaMage 的智能文件夹按活动年份、相册名称和指定来源文件夹筛选相册。学院编辑打开“本年迎新”再搜“签到”，需要知道检索的对象是符合这些规则的相册；进入普通活动文件夹时，子文件夹也在范围内。可以用两本活动名称相似、年份不同的相册检验这个区别。[Lightroom Classic 合集规则](https://helpx.adobe.com/lightroom-classic/desktop/organize-photos-in-lightroom-classic/photo-collections.html) · [Apple 照片智能相簿](https://support.apple.com/en-ie/guide/photos/pht6d60ca71/mac)

## 批量选片与重新分析

Photo Mechanic 的联系表提供返回上次预览照片、打标、清除标记和设星级的键盘操作。digiKam 的质量扫描允许只处理尚未有人标记的照片。两种做法都让编辑能明确控制已经完成的选片工作。[Photo Mechanic 联系表快捷键](https://docs.camerabits.com/support/solutions/articles/48000317837-keyboard-shortcuts-windows) · [digiKam 质量扫描](https://docs.digikam.org/en/maintenance_tools/maintenance_quality.html)

可用一批活动连拍测试 MaMage 的选片流程。请两位编辑各自先手动选出拟发照片，再查看模型推荐，记录为了决定是否采用推荐而打开原图的次数、合影中需要放大的人脸数和最后撤销的推荐数。界面可以优先处理未审照片，明确保留人工推荐。候选版已支持键盘打开相似组照片、在手机展开模型对单图的解释，并能区分关闭分析与模型返回空结果。批量人工采纳率仍需要编辑实际操作才能测量。

## 活动素材交付

Lightroom Classic 可以给导出文件按序号命名，并让编辑选择遇到重名时如何处理。digiKam 在批处理队列中并列展示原文件名和目标文件名，允许按另一版本保存。给学院供图人交付「迎新／报到」和「迎新／开幕式」各一张同名相机照片时，编辑需要从解压后的文件名辨认活动、环节和照片，核对调色后的画面也同样重要。[Lightroom Classic 导出设置](https://helpx.adobe.com/lightroom-classic/desktop/export-photos/export-files-disk-or-cd.html) · [digiKam 批处理队列设置](https://docs.digikam.org/en/batch_queue/queue_settings.html)

MaMage 的交付验收可以用一张已调色照片和一个原视频。解压后核对两个文件的数量、名称、像素或原始字节，再移除一个测试源文件重试。第二次如果仍然给出可正常解压的单文件包，编辑会漏交素材。对重复导出还应在相册改名、移动环节和重新调色后各做一次，检查最新包内的名称与画面。

## 相似连拍和跨相册副本

Immich 允许逐图选留。如果只保留一张，会把其他图的相册归属和部分元数据归到保留图；保留多张时可将它们叠放。digiKam 允许指定参考相册，也可以仅在参考相册外查找相似图。PhotoPrism 则能把同源但不同格式、色彩或尺寸的文件收进一组。这三种设计分别回答了留哪张、在哪找和怎样呈现不同版本。[Immich 重复照片审核](https://docs.immich.app/features/duplicates-utility/) · [digiKam 相似视图](https://docs.digikam.org/en/left_sidebar/similarity_view.html) · [PhotoPrism 文件堆叠](https://docs.photoprism.app/user-guide/organize/stacks/)

MaMage 编辑主动复制到宣传部的照片可能仍需要留在学院原相册。一个适合试点的入口是编辑先选定自己可读的两本活动相册，界面分别展示已知来源相同的副本和视觉近似的连拍，让编辑核对每本相册里的用途、图注与人物标注。可以先用 10 组连拍、10 组跨相册主动复制、5 组后期调色版本记录编辑的选择，以及误把两组稿件当成同一交付的次数。试点先提供逐组对照和打开相册，涉及素材删除、元数据合并的动作由人明确决定。

## MaMage 的起点

美国国家标准与技术研究院维护的 trec_eval 将单查询计算和跨查询汇总分开，并能指定汇总时采用的查询集合。MaMage 还会为延迟测试重复发送同一个查询。比较两个排序版本时，应让每个已标注查询取得相同权重，另行统计每次请求的耗时和失败。MaMage 的 nDCG 使用指数增益，直接与使用原始等级作增益的工具比较前需要对齐定义。[trec_eval 的查询汇总选项](https://github.com/usnistgov/trec_eval/blob/main/trec_eval.h) · [trec_eval 的 nDCG 增益定义](https://github.com/usnistgov/trec_eval/blob/main/m_ndcg_cut.c)

仓库记录了相册内检索、文件夹递归检索，以及“仅看本人上传”的组织可见范围。推文生成和改稿会依照片 ID 重新读取有权访问的配图资料。人物通过照片、人脸和人物 ID 关联。学院窗另有供图范围和禁止外发规则。以下建议沿用这些约束。[范围检索](../audits/20261017-scoped-ai-search.md) · [组织可见性](../organization-photo-visibility.md) · [推文配图上下文](../news-photo-context.md) · [学院窗供图](../college-window.md)

## 给读者的图注和给读屏用户的图片说明

IPTC 为新闻照片的描述、无障碍替代文本、描述撰写者和发布署名分别定义了字段。W3C 的示例强调，图片在这篇文章中传达了什么，决定读屏用户需要听到哪些信息。供图账号本身不能证明摄影作者身份。[IPTC 照片元数据标准](https://www.iptc.org/std/photometadata/specification/IPTC-PhotoMetadata-2025.1.html) · [W3C 信息性图片示例](https://www.w3.org/WAI/tutorials/images/informative/)

可在迎新活动稿做一次成对试写。正文图注“学生志愿者介绍报到流程”需要供稿记录支持；画面里确实可见的“志愿者指向展板右下方的二维码”可以作为候选替代文本。编辑分别核对两句，网页保留图注和图片说明各自的位置，Word 保留可见图注与图片属性里的说明。验收时还应将图片紧邻的下一句正文逐字核对，避免它被误收进图注。

## 从视频里找到一句话

Adobe Premiere 将转写文本、素材元数据和画面搜索分别呈现。同一视频可以命中不同时间段，编辑打开画面结果后可直接查看对应区间。Azure AI Video Indexer 的输出为语音、画面文字等线索分别提供出现时间。两者说明了时间点对交付剪辑的价值，未提供适用于学校录音条件的识别准确率。[Premiere 媒体搜索说明](https://helpx.adobe.com/ca/premiere/desktop/organize-media/file-organization/media-intelligence-and-search-panel.html) · [Azure 视频索引结果结构](https://learn.microsoft.com/en-us/azure/azure-video-indexer/insights-overview)

MaMage 已有内网转写、时间段和相册内视频搜索。先在单条视频里让编辑输入一句话，回到对应的原声进行核对，可直接利用现有数据。建议用校内访谈选十处原话，覆盖同音人名、掌声、连续重复词和长片尾段，记录首次定位耗时、跳转与人工时间点的偏差。供稿人身份、发言人身份和画面中的人物应分别核实。

## 两名编辑同时改一篇稿

Ghost 要求更新文章时带上读稿时取得的更新时间，用于识别内容冲突。WordPress 的自动保存可在浏览器崩溃或断网后用于恢复，编辑可单独比较修订版本。这两种做法对应校园编辑的两个不同问题：别人的新稿是否会被覆盖，以及自己刚写的字还能不能找回。[Ghost 文章更新接口](https://docs.ghost.org/admin-api/posts/updating-a-post) · [WordPress 修订与自动保存](https://wordpress.org/documentation/article/revisions/)

MaMage 还有一个特殊的写入者。用户保存稿件后，后台可能稍后把正文中的图片替换为自有存储地址。这个动作需要核对最初读取的正文。编辑修改标题或正文则应使用用户编辑版本号。验收可以在保存期间继续输入，并在另一标签页更新同一篇稿，确认每次保存对应的内容、落库的作者和编辑最终看到的标题。

## 迁移建议与试点验收

以下数字均为拟定验收目标。使用测试工作空间、虚构姓名和有使用许可的活动图，先由两名编辑独立标记标准答案并核对分歧。

1. **优先做图注出处。** 在公众号草稿里点选 AI 建议的图注，可打开对应原图，看到每个姓名、动作的依据，分别注明人工确认的人物关联、AI 画面描述或编辑补录的活动材料。模型建议保留生成时间和模型版本，采纳时记录审核人。例如，即使已确认陈老师在场，要写“陈老师为新生颁奖”，仍须核对活动记录或供稿人说明。出处留在内部草稿，复制公众号正文时只带已采纳的图注。抽查 20 条图注，20 条均能定位原图。另设 10 条缺依据的姓名或职务，进入已确认图注的数量为 0。
2. **把合影纠错限定到一张脸。** 在原图上允许审核人选择“认错人”，可改指或暂留未知。保存前列出引用这张脸的草稿，保存后将对应图注标为待复核，保留原稿和修改记录。避免因一次错认批量改名，也避免 AI 重跑覆盖人工决定。用 10 例双人合影错配验收，相关草稿全部提示复核，其他人物、同名者及无关图注误改 0 处。
3. **让中文查询显示实际生效的条件。** 例如“在迎新相册找上周穿红马甲引导新生的志愿者”，结果页显示相册和具体日期，每张候选图注明衣着、动作来自哪个人物或仅来自整张画面。证据不足的图放入“相似候选”，由编辑展开。避免把甲穿红衣、乙在引导的合影算作严格命中。在同一测试图库用 20 条有标准答案的查询比较现有界面与试点界面，至少 16 条在前五张找到可用图，选定首张可用图的中位耗时至少下降 20%。另测 10 次跨部门或仅本人可见的查询，结果与计数泄露均为 0。
4. **让部门交付有明确的接手人。** 学院供稿人在活动相册勾选照片送融媒体编辑复核。待办显示来源部门、相册和提交人，可逐图退回并写明缺少的资料。只为已有阅图权限的人派单，采纳仅对本次选图生效。避免照搬公开征集链接或将相册整批批准等同于可外发。用两部门走查 12 张图，含 3 张须退回、2 张禁止外发。3 张退回图均能回到原供稿人，2 张受限图进入外发清单的数量为 0。
5. **给 AI 标签保留人的决定。** 从易混的“讲座／答辩”做起，在单图并排显示标签、生成来源和审核状态，提供“采纳、改词、驳回”。重新分析可提出新建议，保留人工改词和驳回记录。部门自定义词只在该部门生效。取 20 张已纠错照片重跑一次，人工决定全部保留，其他相册同名标签被改写 0 次。

### 访客打开分享链接

Lightroom 将公开链接、定向邀请、JPG 下载、照片元数据与位置信息分别设置。校园照片平台也应分别验收访客在网页看图、取原文件，以及查看附加信息时得到的内容。首次打开活动分享时，先展示照片和入口，自拍检索与文件夹组件只在实际使用时加载。此次改动测量了入口资源和交互，分享是否允许下载仍沿用现有规则。[Adobe Lightroom 分享设置](https://helpx.adobe.com/lightroom/mobile/share-save-and-export/create-shared-albums-for-others-to-contribute.html)

苹果“预览”允许直接选择并复制照片中文字。MaMage 已保存的识别结果是一段文字，当前可以先在检索摘要及完整识别文本里标记命中词，方便编辑核对横幅名称、标点和大小写。若以后要在照片画面上圈出具体文字，需要在识别时保留每行或每个词的位置，并验证缩放和旋转后的定位。[Apple 预览中的实况文本](https://support.apple.com/en-gb/guide/preview/prvw625a5b2c/11.0/mac/27)

## 采访剪辑的恢复与分析成本

Kdenlive 打开工程时会检查是否有较新的自动保存内容。编辑还可以从当前工程的备份列表选择一个旧版本。这两个入口分别服务于断电后继续工作、主动找回改动前的内容。[Kdenlive 自动保存](https://docs.kdenlive.org/en/project_and_asset_management/file_management/auto_save.html) · [Kdenlive 工程备份](https://docs.kdenlive.org/en/project_and_asset_management/file_management/backup.html)

MaMage 的共用电脑还需要考虑账号和小组。浏览器里的剪辑进度要能说明所属工作空间以及是否已收到云端确认。两台设备改同一云端工程时，保留当前时间线、让编辑另存，可以直接用已有的工程版本号实现。项目级历史版本列表仍是后续选项。

Premiere 可以从本机缓存复用画面分析，也可以将分析结果放在素材旁的文件中，让另一台电脑继续使用。对 MaMage 的启发是复用已经入库的镜头分析，并让编辑分清技术分段、成功识别的画面以及缺失的转写。内网摄录素材可用一段静音演出、一段带采访人声的视频及一次视觉模型暂时不可用来检验这三种状态。[Premiere 的媒体分析与转写缓存](https://helpx.adobe.com/premiere/desktop/organize-media/file-organization/manage-media-intelligence-metadata.html)

### 用采访原话选镜头

Premiere 的转写和素材时间码相连，编辑可以在采访文字中选择一句话并插入时间线。Kdenlive 的语音编辑器也可以将选中的转写片段插入播放头所在位置。这对校史口述或毕业采访尤其有价值，编辑通常记得一句话，却记不住它在几十分钟素材中的位置。[Premiere 文字剪辑](https://helpx.adobe.com/sg/premiere/desktop/edit-projects/edit-video-using-text-based-editing/add-clips-to-the-timeline-using-text-based-editing.html) · [Kdenlive 语音编辑器](https://docs.kdenlive.org/en/effects_and_filters/speech_to_text.html)

MaMage 已有带起止时间的转写。本轮先把和编辑目标有关的原话送到粗剪工具，记录实际取用的素材数，并用采访后段的句子检查选段。候选版也支持在原片转写里搜索原话、试听并加入时间线。用合成校园广播核对了 2.332 至 5.937 秒这一句在电脑和手机上的取段、入轨与撤销。

### AI 配图进入稿件后的核对

Adobe Experience Manager Assets 的示例为替代文本、活动类型等字段分别配置生成条件。活动类型可限制在特定标签下，编辑先用有代表性的照片预览生成结果，再抽查低置信度样本。校园图库可以用迎新报到、会议合影、运动抓拍三种素材做对照，分别记录编辑是否保留标签、是否重写图题、是否纠正读屏描述。模型自身的置信度只能帮助安排核对顺序。[Adobe 字段级元数据实践](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/assets/best-practices/brand-aware-metadata-best-practices)

此次先把编辑确认后的各字段完整交给下一个环节。新闻稿预览和 Word 导出的核对使用同一张照片，检查可见图题与图片属性。推文换图时清除上一张的描述，裁切同一张照片时保留描述，编辑可在排版画布修改。以上验证覆盖本地浏览器和实际生成的文件。真实稿件中生成描述的准确率、在微信后台粘贴后能保留哪些属性，仍需分别实测。

## 同一张图在多处候选中出现时

Lightroom Classic 支持按拍摄时间或画面相似度把照片归成一组，浏览时可以展开。Apple 照片允许摄影者在连拍中逐张选择，并保留其余照片。这两种流程都给编辑留出了重看相邻画面的机会。[Adobe 组照说明](https://helpx.adobe.com/ca/lightroom-classic/desktop/organize-photos-in-lightroom-classic/auto-stack.html) · [Apple 连拍选片说明](https://support.apple.com/guide/photos/view-photo-bursts-pht8745d2677/mac)

在 MaMage，一张图经过跨册复制会有新的照片编号。编辑同时为“致辞”和“活动现场”配图时，候选可能包含原片及其副本。候选版用已知复制来源安排默认选项，编辑仍可主动复用。两张连拍即使构图接近，也可能分别记录握手前后两个时刻。这一版保留它们各自的候选资格。若进一步引入相似画面分组，可让两名校园编辑标注“同一时刻可互换”和“必须分别保留”的样例，再比较漏选关键动作的比例和每组挑片耗时。

### 编辑已经选好一张图之后

Bynder 将完全相同的文件和视觉上相似的图片分别列出，并按使用者的可见权限展示。Lightroom Classic 允许摄影师查看某次推荐的依据，也可以独立更改取舍。对校园推文，这对应一个具体操作：前文已经用了某张合影，后面还有几个空图位。即使稿件里用了裁切版，编辑仍想先看到新的候选，必要时也能主动重复用图。[Bynder 重复素材审核](https://support.bynder.com/hc/en-us/articles/23257091619090-How-To-Use-Bynder-s-AI-Powered-Duplicate-Manager) · [Lightroom Classic 辅助选片](https://helpx.adobe.com/lightroom-classic/desktop/organize-photos-in-lightroom-classic/assisted-culling.html)

MaMage 可以从当前稿件的图库照片编号、裁切前的原图和已有图片地址建立对照，再结合此次可见候选的复制来源，为编辑标出“稿中已用”。这种判断能解释为什么建议换一张。只有裁切后的独立图片且没有原图线索，或只有未能与稿内图片建立联系的历史副本时，仍可能重复推荐。编辑实际节省多少换图操作，需用他们的完整推文记录。

### 部门接手采访录像后能否继续按原话找镜头

Microsoft 365 的视频文档明确说明，视频在 OneDrive 或 SharePoint 内复制时会生成独立的转写副本，移动时随视频移动。编辑可在播放器里改文字，读者能点选一段文字跳到对应位置。Premiere 也允许给单个源素材选择转写语言和是否区分讲话者，再把结果带入剪辑工作。应把录像视为这份转写的来源，分享建立后替换成另一段采访时，原分享的副本还需要对应当时的录像。[Microsoft 的转写存储与复制说明](https://support.microsoft.com/en-us/clipchamp/stream-pages/view-edit-and-manage-video-transcripts-and-captions) · [Premiere 单个源文件转写](https://helpx.adobe.com/premiere/desktop/edit-projects/edit-video-using-text-based-editing/transcribe-individual-source-files.html)

可用一段已转写的校园采访、一段无音轨的演出、一段分享后被替换的同名录像做交接验收。让接收人用采访中的一句话打开对应秒数，再检查无音轨素材是否重复进入转写队列、原采访副本中是否出现替换录像的台词。原文件在对象存储中原地被覆盖、数据库路径完全相同时，现有来源比较无法发现这次变化。

### 交付录像时辨认原片和播放版

Adobe Experience Manager Content Hub 让管理员分别配置原始素材与派生版本的下载。用户在下载时能选择可用版本，多个版本可打入一个 ZIP。对校园图库，摄影组接手剪辑时往往需要相机原片；只有网页播放版时，文件名和下载反馈都应说明实际交付的版本。[Adobe 的素材下载与版本配置](https://experienceleague.adobe.com/en/docs/experience-manager-cloud-service/content/assets/content-hub/download-assets-content-hub)

### 待核对人物的选择

Lightroom Classic 的人物视图可以核对相似照片中建议的姓名。digiKam 会把建议放入待确认区，用户可以确认姓名，也可以保留未知状态。MaMage 可利用已有的前两名候选和跨相册样本，帮助编辑判断是否有合适的人物。人工评测应分别记录前两名是否含正确人物、最终选择是否正确、查看样本所用时间，以及候选全错时编辑能否保留未标注状态。[Lightroom Classic 人物识别](https://helpx.adobe.com/lightroom-classic/help/face-recognition.html) · [digiKam 人物管理](https://docs.digikam.org/en/left_sidebar/people_view.html)

### 相册卡片显示几张代表图

Lightroom Classic 可按画面相似程度或时间组织组照，并用一张照片代表折叠后的组。对活动图库，连拍占大多数时，卡片只有一张代表图也有信息量。MaMage 在有相似度结果时采用服务端选出的图片，保留相册封面。用户进入相册仍可逐张查看。验证重点是缩略图能否打开点中的原照片，以及后台已经去重的照片是否又被预览界面补回。[Lightroom Classic 自动分组](https://helpx.adobe.com/lightroom-classic/desktop/organize-photos-in-lightroom-classic/auto-stack.html) · [组照的折叠、展开与首图](https://helpx.adobe.com/lightroom-classic/desktop/organize-photos-in-lightroom-classic/grouping-photos-stacks.html)

### 选中的素材要在预览和列表里都能认出来

Adobe Bridge 的缩略图视图能同时显示文件、评分和标签，编辑也能在全屏审阅时标记素材。digiKam 可以按评分、选片标记或颜色筛选。对校园活动报道来说，编辑选定一段采访录像后，回到相册仍应能认出这段素材。MaMage 已有“推荐”标签和独立的 AI 照片分级，本轮沿用这两个概念，让录像也能显示已有的推荐标签。[Bridge 内容面板](https://helpx.adobe.com/bridge/desktop/workspaces-and-panels/adjust-content-panel-display.html) · [Bridge 全屏审阅](https://helpx.adobe.com/bridge/desktop/organize-and-find-files/preview-images-and-edit-capture-time.html) · [digiKam 标签视图](https://docs.digikam.org/en/left_sidebar/labels_view.html)

### 同一张脸得到多次确认时怎样计分

Barz 和 Denzler 在 CIFAR 图像分类评测中检查了训练集与测试集中的近重复图，并在替换重复测试图后重新测量模型表现。MaMage 的相册复制会产生相似的评测问题。现有回测按来源关联、文件地址和相同人脸特征把同源照片留在同一侧。NIST 的一对多评测另外区分自动认人和人工审阅候选，后者还需要检验候选都不对时的处理。校园编辑同样需要保留待核对状态。[图像分类数据集的重复图研究](https://www.mdpi.com/2313-433X/6/6/41) · [NIST 一对多识别评测](https://pages.nist.gov/frvt/html/frvt1N.html)

我们另查了参考库内部的重复权重。目标组织有 792 条可用参考记录，按人物、模型和完全相同的归一化特征去重后有 783 条。9 条重复涉及 2 人。候选版让每种特征参与一次打分，重复记录中优先使用明确的人工确认。原始编辑记录均可追溯。按整册和同源照片留出两种办法回测，162 条人工明确标注的汇总结果与原规则相同。此次能够消除重复确认造成的分数偏移，尚无识别准确率提升的实测证据。

### 重复建册可用哪些线索

针对“同一场活动建了两本相册”，检查了目标组织内已归部门、有素材、非私密的 62 本相册。在同部门的 1,830 对组合里，3 对填了同一个活动日期，0 对名称在去除首尾空格和统一大小写后完全相同。跨册核对存储路径和现存的复制来源记录，也没有发现可证实同源的相册对。日期相同的三对仍需编辑判断。相机独立上传的同一张照片可能有不同对象地址，活动日期也可能漏填。

可以先让编辑指定两本册，再由系统列出各自独有照片、已知同源项和需要看图确认的相似项。视觉相似结果应展示两边的照片和相册，编辑逐组选择保留、复制或移动。优先观察编辑是否找对来源，以及一次合册实际花多久。Immich 的重复图审核允许保留多张，digiKam 支持把相似图查找限定为指定相册或排除参考相册。这两类操作提供了对照。[Immich 重复图审核](https://docs.immich.app/features/duplicates-utility/) · [digiKam 查找重复项](https://docs.digikam.org/en/maintenance_tools/maintenance_duplicates.html)

同期抽查的 3 个有文件夹的小组共建了 21 个文件夹，智能文件夹为 0。若要试用自然语言生成筛选条件，先记录编辑是否愿意保留条件，以及下次打开时还能否找到期望相册。目前没有现成的智能文件夹使用量可用于估算收益。

### 从图库插到推文后还能核对完整说明

IPTC 的标题字段可用作检索图片的短名称，描述字段则承载有关画面的事实。在校园供图流程中，照片号、活动名和实际图注应能分别保存。选图时，标题可以帮助识别照片。排版时，完整图注应允许编辑自行缩短，尤其要保住句末的拍摄条件及供图说明。[IPTC 照片元数据用户指南](https://iptc.org/std/photometadata/documentation/userguide/)

本次线上只读统计中，非个人专属相册的 11,643 张照片有 8,095 张描述超过旧排版器的 40 字截断位置。当前已验证保存排版和复制公众号正文两个出口。旧描述的作者未从这项统计推断；每个字段可核实的编辑或 AI 来源应在选图现场供人查看。

### 模型生成期间，人还在改稿

Word 把根据材料起草、修改选定文字、审阅后保留或放弃生成结果列为独立操作。校园编辑同样需要控制 AI 作用于哪一部分，也可能在等待期间继续和供稿人核实标题。MaMage 的模板填充现在能从空画布起草，续写已有稿件时按仍存在的占位符填入。等待期间手动修改的标题、摘要和随后打开的其他稿件都经过真实浏览器验收。[Microsoft Word 的 Copilot 起草与修改说明](https://support.microsoft.com/en-us/word/copilot/draft-and-add-content-with-copilot-in-word)

### 人数和采访原话进入版面之前

美联社的编辑原则要求直接引语保留原话，转述时要忠实保留原意，并交代与报道有关的来源背景。面向校园供稿，模板中的“参与者原话”可以直接和本次采访简报核对。若模型给出了材料中找不到的引语，编辑仍可先采用已有依据的活动名称，回来补原文。对人数采用完整数字和单位的核对，可在进入版面前拦住把 120 人写成 20 人这类错误。材料本身的真实性及发言人归属还需编辑判断。[美联社的引语及来源规范](https://www.ap.org/about/news-values-and-principles/telling-the-story/)

### 连续核对 AI 候选照片时的键盘操作

Lightroom Classic 有在标记选片后前进到下一张的组合键。W3C 的模态对话框示例将键盘焦点留在当前窗口，关闭后回到发起操作的位置。MaMage 一次审核可能连续打开多张候选，还要从相册拿图回来。用四张候选连续确认，可分别检查审核过程中能否只用键盘往前走，以及最后能否回到最初那张卡片。相册表单另需核对日历打开时的 Tab 和 Esc。[Adobe Lightroom Classic 快捷键](https://helpx.adobe.com/lightroom-classic/desktop/introduction-to-lightroom-classic/keyboard-shortcuts.html) · [W3C 模态对话框键盘操作](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/)

### 编辑撤销选片后的结果

Lightroom Classic 允许在照片上切换选片标记，再按标记筛选。Apple 照片的智能相簿会随匹配条件变化自动更新。MaMage 可用同一编辑场景检验这两项交互：搜索本活动的人工推荐，打开其中一张，取消推荐后继续核对原图，关闭预览时看到最新名单。编辑留在预览期间可以改回主意，过程中无需重跑搜索。[Adobe 选片标记](https://helpx.adobe.com/lightroom-classic/desktop/organize-photos-in-lightroom-classic/flag-label-rate-photos.html) · [Apple 智能相簿](https://support.apple.com/en-ie/guide/photos/pht6d60ca71/mac)

### 人工分脸能为同一活动后续照片提供多少帮助

NIST 的静态人脸评测把每个身份可登记的图像数量作为独立条件，允许系统按自身方法结合多张照片。对校园编辑更接近日常工作的测量是：在一次新活动里先标几张脸，随后逐张核对其余照片，记录省下多少次手动查找，同时记录新增错认。参考照和它的副本需要排除在后续验收之外。[NIST 多生物特征静态人脸评测方案](https://www.nist.gov/system/files/documents/2021/08/26/mbe_still_plan_api_093.pdf)

在 MaMage 的历史样本里，每册先标一张脸的回放，让 142 张独立测试脸中的 4 张从待核对变为认对，都来自一个活动。现有的 20 次错认仍需编辑纠正。可以优先在新活动确实缺少本人参考照的场景试用，并记录哪次操作产生了参考、哪些后续确认得以减少。[MaMage 回放口径及逐组计数](../audits/20261202-product-and-ai.md#新活动先人工确认参考照)

### 一次批量纠错能教给后续照片什么

人工拆分面板允许编辑一次点选多张脸。检验纠错效果时，应该从下一次操作开始比较，并排除同一原片及其副本。否则，把一次操作里第二张被选的脸当成“已经得到反馈后的预测”，会把当时系统尚未获得的信息计入收益。这个时间顺序问题也出现在序列推荐的离线评估里。[RecSys 2025 的时间划分研究](https://doi.org/10.1145/3705328.3748164)

MaMage 在固定册外参考库的回放中有 20 次错认，其中 19 次来自一次人工操作。引入该册第一张被错认的人脸后，两册合计只剩 1 张在更晚的人工操作中可供比较。现有证据更适合评估同一批次内如何帮编辑核对候选，后续纠错收益需要新一轮相互独立的活动来验证。

### 零结果与尚在核验的候选

Algolia 在解释零结果报表时提醒运维核对当时的筛选条件和索引版本。Elastic 的搜索分析也把请求、零结果和点击分别统计。MaMage 还有异步画面核验，例如同一次检索已经返回几张有把握的照片，还有一些在队列中。评估校园检索时应分别看空结果、已有部分结果和实际选用，历史日志缺少范围时保留“未知”。[Algolia 零结果报表说明](https://support.algolia.com/hc/en-us/articles/49926439511569-Why-does-a-query-appear-in-Searches-Without-Results-even-though-it-returns-results-when-I-test-it) · [Elastic 搜索分析说明](https://www.elastic.co/guide/en/enterprise-search/current/website-search-start.html)

### 两位编辑核对同一张照片

Lightroom Classic 会标出目录和文件中的元数据冲突，让编辑选用要保留的版本。校园图库有一个更细的情形：一位同事核对图注，另一位同事补上活动标签。这两次修改可以同时保留，只有两个人改动同一项时才需要选择。HTTP 的条件请求也以防止覆盖他人更新为设计目标。MaMage 网页在保存时带上开始编辑时的字段值，由服务端在照片行锁内核对，冲突时返回 409 和最新内容。[Adobe 对元数据冲突的说明](https://helpx.adobe.com/lightroom-classic/desktop/organize-photos-in-lightroom-classic/advanced-metadata-actions.html) [RFC 9110 的写入前置条件](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.1)

### 导入结束后，哪些照片实际可用

Lightroom Classic 在导入前按原文件名、拍摄时间和文件大小识别疑似重复。Immich CLI 提供试运行和结构化结果，供导入者核对将新增的文件。MaMage 的链接转存可以依据来源平台的照片编号确认同一素材是否已在目标相册。编辑还需要看到另一类结果：格式不受支持时，要能展开具体文件名，决定是否另交一份 JPEG。[Lightroom Classic 导入选项](https://helpx.adobe.com/lightroom-classic/desktop/import-photos/photo-video-import-options.html) [Immich CLI 的导入与试运行](https://docs.immich.app/features/command-line-interface/)

## 编辑的意图与操作距离

以下前四个场景来自本轮编辑反馈。点击次数从指定起点计算。部门权限、照片是否仍然存在和实际提交结果均按当前状态判断。

| 编辑遇到的情况 | 要完成的事 | 最短路径和完成标志 |
| --- | --- | --- |
| 同一次活动建了两个相册 | 只整理其中一部分。原册还需要用时复制，归错活动时移动。目标可能是其他部门共享给我的相册 | 选图后点「转到相册」，选定目标并提交。复制是默认方式，移动需主动选择。提交按钮附近可以核对相册全名、部门和张数。操作后能区分原册保留与移除，副本保留可继承的人脸、标签和说明。 |
| 跨几个相册选素材，最后去向尚未决定 | 暂存当前选择，接着找下一批。暂存本身不应改变任何相册的照片数 | 已经勾选时，可直接「存入中转站」。保留当前选择、报告加入与重复数量。以后从中转站选目标复制。 |
| 搜索、人脸或相似图结果中找到一张照片 | 回到拍摄现场的上下文，查看前后画面，或继续整理该相册 | 从结果进入来源相册，按照片编号加载并高亮命中项。跨册或该照片初始不在首屏时，同样无需重新翻找。 |
| 人脸被归错，接下来还有一批要核对 | 这一批已经决定的拆分可以保存，下一张仍由编辑判断 | 在当前页选择人脸，确认后可直接「保存并继续核对」。第二页的例子中省去重开拆分入口和重新加载下一页两步。只想处理这一次的人仍可直接保存返回。 |

另外两项是根据界面走查提出的设计判断，尚未通过真实编辑的观察访谈验证。

- 编辑核对 AI 生成或他人更新的说明时，需要同时看到照片、当前说明和自己的草稿。文件名默认占一行，确实要核对原片时再展开全名。并发修改时，把最新内容和两个处理按钮放在一起，便于对照之后决定采用哪一份。
- 在深层文件夹找同一活动的开幕式和闭幕式时，用户要辨认的是名字中不同的那几个字。应让完整名称在当前视图可读，并让中间任一上级能直接返回。该意图与重命名、分享文件夹等管理意图有不同的操作频率，需要分别验证。

### 画面如何服务这些任务

选图时，把连续的缩略图区域留给比对。计数、全选、选我的、完成放在一起，复制、暂存、下载和移入环节与它们在视觉上分组。把同一任务的控件彼此靠近，可以少一次手指往返。模式切换后的主操作随任务改变；确认目标时，目的相册和提交动作是视觉重点；遇到冲突时，重点移到具体差异与处理动作。画面中的视觉中心取决于内容、尺寸、明暗对比和元素之间的距离。[NN/g 视觉设计原则](https://www.nngroup.com/articles/principles-visual-design/) · [NN/g 菲茨定律](https://www.nngroup.com/articles/fitts-law/) · [IBM Carbon 批量操作](https://carbondesignsystem.com/components/data-table/usage/)

复测分别记录触发次数、翻页或滚动次数、能否辨认目标以及焦点落点。320、390 像素宽和桌面分别截图，浅色、深色都实际操作。44 CSS 像素是本轮选择栏的触控设计目标。关键按钮还要能被指针命中，并且键盘焦点不能完全被固定浮层遮盖。截图能判断控件位置；真实用户首先看哪里、完成任务需要多久，仍需观察或计时。[W3C 目标尺寸](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html) · [W3C 焦点可见区域](https://www.w3.org/WAI/WCAG22/Understanding/focus-not-obscured-minimum.html)


### 编辑核对配图与稿件图题

稿件图题由这次报道决定，图库图注有自己的来源。打开「核对图库原图」时，同时展示原图、稿件图题与图库图注，已知来源显示人工编辑或 AI 生成。看完直接关闭，会回到原内容块。选择「编辑稿件图题」，则把输入位置放回同一张图的图题开头。空图题也可就地补写，草稿沿用原有的撤销记录。这个焦点落点随用户刚选定的下一步而变。[W3C 模态对话框键盘交互](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/)

在 320 × 640、390 × 844 和 1440 × 1000 三种 Chromium 视口，短图题与短图库图注均能同时完整显示。长文本共用照片信息区的滚动条。手机原流程需点开信息、关闭预览、找到原图题再点入；现在打开原图后一步进入同一图题。一般素材查看仍按原来的浏览方式打开。


### 中转站查找、目标相册核对与文件夹返回

从三个相册各暂存 64 项，目标排第 184。390 像素宽的旧预览须滚动 17,066 像素。现在输入原文件名即剩一项，列表滚动距离为零。新暂存记录直接带原文件名；旧记录缺失时，仅在查找时按来源相册补读，读取失败仍可按已有相册名查找。唯一匹配是一张可复制照片时，可直接打开目标选择。测试中，目标不在原先的 100 张勾选里，取消仍保留搜索词和全部勾选。另一次提交核实，结果里选 1 张、结果外选 89 张，实际只复制了结果里的 1 张。

成功回执留在当前页。点「查看目标相册」定位服务器回执中的第一张，普通相册及跨部门共享均适用。详情读取期间若权限撤销，页面清空目标内容并允许返回。浏览器测试覆盖回执不完整、重复编号、移动编号错误，以及原请求重试。访问或复制照片的权限仍由服务端决定。

五级目录的 320 像素卡片视图中，移去重复的目录名和相册数后，首张卡片从距顶 334 像素提前到 288 像素。浏览、搜索使用两种显示方式与三种宽度，长名称从 12 处截断降至 0 处。展开相册「位置」后，点击任一允许访问的上级即可转到该目录。浏览器已有目录信息时展开位置无需补发请求。共享相册收件部门名称过长时可以在发送前读全；完全同名的部门显示已有编号。以上数量来自本地合成数据的浏览器走查。

### 从 AI 推荐里挑照片

在一个有 32 项素材、3 张候选的测试活动中，桌面用户原先打开标记、逐张找图再进入批量操作，需要 7 次操作才能打开转存窗口。现在通过「功能 → AI 推荐照片」进入这 3 张的复核视图，勾选并打开转存窗口共 4 次。320 和 390 像素下，原版缩略图隐藏 AI 徽标，需点开大图核实；新版可以直接浏览候选。入口沿用当前检索或相册范围，排除视频、未知媒体和已拒绝素材。新到的分析结果由编辑决定是否勾选。退出复核恢复原筛选及已有选择。该次测量止于打开目标相册选择窗口。

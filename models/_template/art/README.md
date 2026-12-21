# 立绘放这里

程序会自动扫描本目录：**文件名或文件夹名就是表情名**，不用先改 `persona.json` 的 `emotions`。

- 一张图一个表情：`art/微笑.png`、`art/生气.png`。
- 一个表情多张差分：放进同名文件夹，如 `art/害羞/01.png`、`art/害羞/02.png`；文件夹里的图都会收进这个表情。
- 支持 png / jpg / jpeg / webp；以 `_` 或 `.` 开头的文件、文件夹会被跳过。建议用透明背景。
- 默认脸会优先选「微笑」或「平静」，都没有就用按名称排在前面的一张。想指定别的，在 `persona.json` 写 `defaultEmotion`。

中文文件名最省事。六个基础英文键 `smile`、`reluctant`、`disappointed`、`worried`、`teasing`、`angry` 也会显示成对应中文名；其他自定义英文键会直接显示按键名。想给自定义键配中文标签、手动列多张差分或调整表情节奏，再看上一级的 `models/README.md`。

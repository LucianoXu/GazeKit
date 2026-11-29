# GazeKit

[English](README.md) | 中文

用笔记本内置摄像头在浏览器里做视线追踪和眨眼事件检测。纯前端 ES 模块，无需构建，MediaPipe 模型随套件本地存放，不依赖外网。

## 快速开始

```html
<script type="module">
  import { GazeTracker } from './GazeKit/index.js';

  const tracker = await GazeTracker.create({ screenDiagonalInches: 16.2 });
  await tracker.calibrate();                         // 全屏校准，约 40 秒

  tracker.on('frame', ({ gaze }) => {                // 每个摄像头帧一次，约 30 次/秒
    if (gaze) console.log(gaze.x, gaze.y);           // 视口像素，和 clientX / clientY 同一坐标系
  });
  tracker.on('blink', ({ kind, duration }) => {      // kind: 'blink' | 'left' | 'right'
    if (kind === 'left') console.log('左眼单眨', duration);
  });
</script>
```

页面必须在安全上下文里打开（`localhost` 或 https），否则浏览器不给摄像头权限。完整用法见演示页面的 `app.js`。

## 运行演示

```
./Run.sh            # 启动本地服务器并用 Chrome 打开，默认端口 8792
```

或者手动运行 `python3 Server.py 8792`，再打开 `http://localhost:8792/`。只需要 Python 3 和 Chrome，没有其他依赖。演示里按 S 会把本次会话的数值记录存到 `data/`；这个目录不进仓库。

如果摄像头有画面，但控制台出现 `kGpuService`、`emscripten_webgl_create_context` 或 `activeTexture` 错误，说明图形处理没有正常运行。请在 Chrome 地址栏打开 `chrome://settings/system`，开启「使用图形加速功能（如果可用）」，重新启动 Chrome 后再打开演示。若仍然失败，打开 `chrome://gpu` 检查 WebGL / WebGL2 的状态。此版本的 MediaPipe 即使使用 CPU 推理，也需要 WebGL 处理输入图像。

套件使用独立的普通网页画布运行模型，避免自动选择不可用的离屏 WebGL 路径。没有可用的 WebGL 2 时，启动会直接失败；运行中检测报错时，套件会停止处理并释放摄像头，具体错误可从 `status.error` 读取，演示页面也会显示原因。

## 接口

### `GazeTracker.create(options)` → `Promise<GazeTracker>`

加载人脸模型并打开摄像头。摄像头权限被拒绝时，错误的 `name` 是 `NotAllowedError`。

| 选项 | 默认值 | 说明 |
|---|---|---|
| `screenDiagonalInches` | 无，校准前必须给 | 摄像头所在屏幕的物理对角线，用来把像素换算成厘米 |
| `camera` | 匹配 FaceTime / built-in 的正则 | 有多个摄像头时优先选哪个。外接或手机摄像头位置不对，会破坏几何关系 |
| `depthScale` | `1.7` | 对 MediaPipe 深度的修正，对应 720p 下约 1000 px 的焦距。换别的摄像头可能要改 |
| `fullscreen` | `true` | 校准和验证时是否进入全屏 |
| `traceSeconds` | `0` | 为 `sessionLog()` 保留多少秒的逐帧记录 |
| `messages` | `{}` | 覆盖校准界面的文案，键名见 `GazeKit/stage.js` 里的 `MESSAGES` |
| `assets` | 套件内的 `vendor/` | MediaPipe 运行时和模型所在目录 |

### 方法

| 方法 | 作用 |
|---|---|
| `calibrate()` | 全屏校准：眼睛跟随移动红点约 30 秒，再盯住中央红点小幅转头约 7 秒。返回 `{ samples, cvErrorCm, lagMs }` |
| `validate({ distanceCm })` | 用 12 个校准没用过的注视点实测误差。返回 `errorCm`、`errorDeg`、`horizontalCm`、`verticalCm`、`jitterCm`、`distanceCm` 和逐点的 `points` |
| `topUp()` | 在当前姿势下追加 5 个注视点，与已有校准合并后重新拟合 |
| `exportCalibration()` / `importCalibration(data)` | 把校准导出为普通对象，或从中恢复。屏幕尺寸不同会拒绝导入 |
| `sessionLog(reason)` | 本次会话的全部数值记录（特征、头部姿态、目标点、验证帧、眨眼事件），不含图像 |
| `setScreenDiagonal(inches)` | 修改屏幕对角线 |
| `on(type, fn)` / `off(type, fn)` | 订阅和取消事件 |
| `stop()` | 关闭摄像头，移除套件加到页面上的所有元素 |

`calibrate()`、`validate()`、`topUp()` 运行时用户按 Esc，Promise 以 `Cancelled` 拒绝（可从 `GazeKit/index.js` 导入）。

只读属性：`calibrated`、`status`（`face`、`distanceCm`、`fps`、`camera`、`videoWidth`、`videoHeight`、`error`；`error` 正常时为 `null`，运行失败时为错误字符串）、`video`（摄像头的 `<video>` 元素，可用来画预览）。

### 事件

`frame`，每个摄像头帧一次：

| 字段 | 说明 |
|---|---|
| `gaze` | 平滑后的注视点 `{ x, y }`，视口像素；未校准或没检测到人脸时为 `null` |
| `raw` | 未平滑的单帧估计 |
| `blinking` | 是否正在眨眼。眨眼期间 `gaze` 保持不动 |
| `face` | 是否检测到人脸 |
| `distanceCm` | 估计的观看距离 |
| `landmarks` | MediaPipe 的 478 个人脸关键点 |
| `t` | 时间戳，秒 |

`blink`，一次闭眼结束时触发：`{ kind, start, duration, long, gaze }`。`kind` 是 `'blink'`（双眼）、`'left'` 或 `'right'`（用户自己的左右）；`long` 表示闭眼不短于 0.4 秒；`gaze` 是闭眼前的注视点。

## 实测结果

以下全部来自一个人、一台 16 寸 MacBook Pro、室内光线，2026-11-27 的两次会话，每次验证 12 个点：

| 情况 | 平均误差 |
|---|---|
| 校准后同姿势 | 2.35 cm、2.44 cm（约 2.6–2.8°） |
| 校准后身体后仰约 15 cm | 1.76 cm（约 1.5°） |
| 沿用 20 分钟前另一次会话的校准 | 3.9–5.4 cm |

帧间抖动约 0.3 cm，误差主要是系统性的。

还没有测过的情况：

- 其他人的脸、戴眼镜、其他机型和摄像头。
- 当前模型在屏幕倾斜后的表现（旧模型在这种情况下很差，是修正的起因；修正后只在旧数据上回放过，约 3.3 cm）。
- `topUp()` 和导入旧校准后再 `topUp()` 的效果。
- Chrome 以外的浏览器。

眨眼检测的阈值是按同一个人的数据定的：这个人眨左眼时眼睑只闭合到 30–55%，眨右眼到约 17%。别人可能需要调整 `BlinkDetector` 的参数。

## 工作原理

1. MediaPipe FaceLandmarker 每帧给出人脸关键点、表情系数和头部姿态。
2. 从中取 11 个特征：双眼平均的虹膜位置和上下眼睑位置、四个"看向上下左右"的表情系数、头部三个转角。
3. 岭回归把特征映射成"视线相对头部的方向"。
4. 用头部的旋转和位置把这条视线投射到屏幕平面。距离和平移因此不需要学习系数，这是后仰后仍然准确的原因。
5. 跟随校准时眼睛会滞后于红点（实测 150–250 ms，含摄像头延迟），拟合时自动估计这个延迟。
6. 输出经过注视滤波：注视时强平滑，眼跳时立即跟上；眨眼期间冻结，并撤回检测到眨眼之前 0.1 秒的数据。

## 使用条件

- 摄像头在屏幕顶部正中，页面所在窗口在这块屏幕上。窗口不必全屏，移动窗口不会让校准失效。
- 脸正对屏幕，光线从正面来。
- 校准时转头幅度保持在 10° 以内；超过的部分会被丢弃。

## 测试

```
node GazeKit/test/Math.test.mjs             # 用模拟的人脸检查模型、延迟估计和眨眼检测
node --experimental-vm-modules GazeKit/test/Runtime.test.mjs  # 模拟 WebGL、模型和摄像头故障，检查失败处理与资源释放
node GazeKit/test/Replay.mjs data/*.json    # 用录下的真实会话给当前模型重新打分
```

模拟测试通过不代表真人上准确：有一个模型变体通过了模拟，在真实数据上却差了三倍。改动模型后以 `Replay.mjs` 的结果为准。`Replay.mjs` 只认 `sessionLog()` 第 6 版及以后的格式。仓库里不带会话记录（它们是某个人眼睛和头部姿态的数值记录），要回放请先用演示页面录自己的。

## 文件

| 文件 | 内容 |
|---|---|
| `GazeKit/index.js` | `GazeTracker`：摄像头、逐帧处理、对外接口 |
| `GazeKit/stage.js` | 校准和验证用的全屏界面 |
| `GazeKit/math.js` | 特征提取、视线模型、眨眼检测、滤波。不依赖 DOM，可在 node 里运行 |
| `GazeKit/vendor/` | MediaPipe tasks-vision 0.10.14 的运行时和人脸模型（Apache-2.0，来源见其中的 `README.md`） |
| `GazeKit/test/` | 模拟测试和会话回放 |
| `index.html`、`app.js` | 演示页面 |
| `Server.py`、`Run.sh` | 演示用的本地服务器和启动脚本 |

要在自己的项目里用，复制整个 `GazeKit/` 目录即可。

## 许可证

本仓库的代码采用 MIT 许可证，见 `LICENSE`。`GazeKit/vendor/` 里的 MediaPipe 文件采用 Apache-2.0。

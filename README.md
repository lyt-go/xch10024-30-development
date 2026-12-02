# 野簿 · 现场记录

现场人员用手机离线记录点位观察和位置，回到网络后仍可核对本机留存的日志。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 观察点位 | `site` | 观察点位 | 点位名称、区域名称、路径编号 |
| 步行路线 | `route` | 步行路线 | 起始点位、终止点位、路段长度 |
| 到访记录 | `visit` | 到访记录 | 到访时刻、观察人员、点位名称 |
| 现场气象 | `weather` | 现场气象 | 云量记录、风力等级、观测时刻 |
| 地表记录 | `surface` | 地表记录 | 地表类型、覆盖程度、观测范围 |
| 采样标记 | `sample` | 采样标记 | 样点编号、采样深度、采样方法 |
| 随手笔记 | `note` | 随手笔记 | 记录地点、观察主题、记录人员 |
| 定位记录 | `location` | 定位记录 | 定位时刻、经纬坐标、定位精度 |
| 照片索引 | `photo` | 照片索引 | 拍摄对象、拍摄时刻、来源设备 |
| 手绘草图 | `sketch` | 手绘草图 | 草图名称、绘制范围、绘制时刻 |
| 物种观察 | `species` | 物种观察 | 物种名称、个体数量、活动迹象 |
| 路况异常 | `hazard` | 路况异常 | 道路名称、通行状况、发现时刻 |
| 随行器材 | `gear` | 随行器材 | 器材编号、校准时刻、电量记录 |
| 草稿整理 | `draft` | 草稿整理 | 草稿标题、修改时刻、对应点位 |
| 日志复核 | `review` | 日志复核 | 记录编号、复核人员、修订说明 |
| 行程汇编 | `bundle` | 行程汇编 | 行程名称、覆盖日期、汇编人员 |
| 交付记录 | `exportlog` | 交付记录 | 导出范围、接收人员、交付时刻 |
| 班次交接 | `shift` | 班次交接 | 出发人员、接替人员、交接地点 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `field-notebook:entries` 这一项，或调用 `resetModule(模块)`。

## 工作台使用

移动入口 /desk/index.html。使用 HTTPS 或 localhost 首次在线打开。草稿与状态存于 localStorage，确认的日志存于 IndexedDB。支持定位、离线重开及 JSON 导出，数据按设备及站点保留。

### 离线核对与保存受理（/desk 下的移动工作台）

- **待访问入口**：填了点位名称、尚未受理的草稿都列在现场观察页，可带草稿（观察笔记 + 实测坐标）进入点位工作台 `verify.html` 核对，核对后经「返回现场观察」回到同一份表单继续保存。
- **断网保护**：离线时点「业务模块」会被拦在可用的观察页，引导走待访问入口，不再跳进打不开的页面。
- **保存受理可追溯**：每次保存先写一条 `in-flight` 受理记录再写 IndexedDB。页面在结果返回前被关掉时，重开会按本机是否已有该观察对账——已写入则记为已受理，同一观察不会再产生第二条；未写入则保留原笔记和定位，可继续填写。
- **点位确认请求**：离线核对只写本机「待核实」请求并保留原事项，联网后在点位工作台按原请求取回结果，请求幂等、不重复确认；待核实未取回前不能完成该表单的保存。
- **已撤回点位**：目录中「已撤回」的点位不可确认，需在工作台明确另选正确点位（另发核对请求，旧确认与已保存日志均不改动）；草稿的笔记和实测坐标始终跟随本次核对，已保存的旧观察按原地点回查，IndexedDB 只插入不覆盖。
- 页面底部提供联网状态演示开关（跟随设备 / 模拟联网 / 模拟断网），便于验证完整断网重连流程。
- 旧版单草稿键 `field-notebook-draft` 首次打开时自动迁移到新状态库 `field-notebook:desk-store:v1`。

### 移动工作台模块

| 文件 | 职责 |
| --- | --- |
| `public/desk/storage.js` | 本机状态库：草稿、保存受理台账、点位确认请求的存取与状态流转 |
| `public/desk/points.js` | 点位目录播种/匹配、确认请求与另选请求的纯逻辑 |
| `public/desk/observations.js` | 保存决策（幂等、待核实拦截、对账）与观察行组装 |
| `public/desk/connectivity.js` | 联网判断与断网/恢复监听 |
| `public/desk/db.js` | IndexedDB 封装，已存在的观察 id 只读取不覆盖 |
| `public/desk/main.js` / `verify.js` | 现场观察页 / 点位工作台页面逻辑 |
| `frontend/desk-tests/` | 纯逻辑单测与 DOM/IndexedDB 垫片端到端流程测试，`node --test` 与 `node integration.mjs` 运行 |

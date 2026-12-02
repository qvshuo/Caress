# Caress

适用于 Emby 的 JAV 元数据刮削与封面处理工具。通过 Emby API 直接写回，不挂载或修改媒体文件，不写 NFO。

## 功能

- **作品识别**：按视频或 STRM 文件名识别 Emby 媒体库中的 JAV 作品；
- **元数据刮削**：按来源优先级获取作品信息，支持中文翻译与演员名称匹配；
- **封面处理**：自动获取并裁剪封面，支持手动调整，同时补充背景图和演员头像。

## 部署

```sh
git clone https://github.com/qvshuo/Caress.git
cd Caress
docker compose up -d --build
```

## 配置

打开 `http://服务器地址:8098`，填写 Emby 地址与 API Key，连接并选择需要刮削的媒体库。按需配置 OpenAI 兼容翻译服务与来源优先级。

详细行为与边界见 [架构契约](docs/architecture.md)。

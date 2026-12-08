# AI Agent Rules

## 域名与地址规范

- **禁止使用真实/私有部署域名**：在代码、注释、文档、示例、配置模板及测试用例中，严禁硬编码或出现任何真实的私有部署域名、生产环境域名或公司内部域名。
- **统一使用示例域名**：
  - Proxyflow 服务示例地址统一使用 `https://proxyflow.example.com` 或本地地址（如 `http://localhost:3100`、`http://localhost:9000`）。
  - 业务后端示例地址统一使用 RFC 2606 保留示例域名（如 `https://api.example.com`、`https://qa.example.com`、`https://dev.example.com`）。
- **通过配置注入真实地址**：实际部署或联调所需的服务地址必须通过环境变量（如 `PROXYFLOW_URL`）或外部参数传入，不得写死在仓库文件中。

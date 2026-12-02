# ability-growth-system 接口文档

> 本文档由源码自动提取生成（`scripts/gen_api_docs.py`），与代码同步维护。
> 数据落库：Cloudflare D1 `ability_growth`。

## 路由总览

| 模块 | 端点数 |
|---|---|
| `/auth` | 4 |
| `/backups` | 3 |
| `/health` | 1 |
| `/profile` | 1 |
| `/stats` | 1 |
| `/stores` | 7 |
| **合计** | **17** |

## `/auth`

| 方法 | 路径 | 需登录 | 入参 | 主要响应字段 |
|---|---|---|---|---|
| `POST` | `/auth/login` | — | — | — |
| `POST` | `/auth/logout` | — | — | — |
| `GET` | `/auth/me` | — | — | — |
| `POST` | `/auth/register` | — | — | — |

## `/backups`

| 方法 | 路径 | 需登录 | 入参 | 主要响应字段 |
|---|---|---|---|---|
| `GET` | `/backups` | — | — | — |
| `POST` | `/backups` | — | — | — |
| `POST` | `/backups/:id/restore` | — | — | — |

## `/health`

| 方法 | 路径 | 需登录 | 入参 | 主要响应字段 |
|---|---|---|---|---|
| `GET` | `/health` | — | — | — |

## `/profile`

| 方法 | 路径 | 需登录 | 入参 | 主要响应字段 |
|---|---|---|---|---|
| `GET` | `/profile` | — | — | — |

## `/stats`

| 方法 | 路径 | 需登录 | 入参 | 主要响应字段 |
|---|---|---|---|---|
| `GET` | `/stats` | — | — | — |

## `/stores`

| 方法 | 路径 | 需登录 | 入参 | 主要响应字段 |
|---|---|---|---|---|
| `DELETE` | `/stores` | — | — | — |
| `GET` | `/stores` | — | — | — |
| `POST` | `/stores/:id/bulk` | — | — | — |
| `GET` | `/stores/:store` | — | — | — |
| `DELETE` | `/stores/:store/:id` | — | — | — |
| `GET` | `/stores/:store/:id` | — | — | — |
| `PUT` | `/stores/:store/:id` | — | — | — |

## 通用约定

- 响应统一信封：`{ success: boolean, data: T | null, error: { code, message } | null }`。
- 认证方式：HttpOnly Cookie 会话（登录后由服务端下发），受保护接口未通过校验返回 401。
- 写接口需带 `Origin` 同源或 `Sec-Fetch-Site` 非 cross-site，否则 403。
- 幂等：带 `idempotencyKey` 的写接口重复提交返回首次结果。

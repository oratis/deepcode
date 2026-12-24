# 用 USDC 支付付费资源

有些网页、API 和 MCP 工具按次收费：不付钱时返回 HTTP 402 和一份报价。打开这个功能后，DeepCode 可以用 [x402](https://github.com/x402-foundation/x402) 协议以 USDC 付款，再取回内容。

- **默认关闭。** 不打开时，402 只是一个普通错误。
- **默认只用测试网**（Base Sepolia，币没有价值）。主网要你自己写进配置。
- **每一笔都要你当场批准**，任何权限模式都不能跳过。唯一的例外是收费的模型网关：你可以为一个会话批准一笔总额度。
- **DeepCode 不接触私钥。** 签名由你自己的钱包程序完成。

目前没有在真实链上验证过，只用本机模拟服务和假签名器测试过。请先跑完下面的测试网步骤，再考虑主网。各地对加密货币的规定不同，使用前请自行确认；这一点见[方案第 6 节](WEB3_PAYMENTS_PLAN.md)。

## 哪些地方会付款

| 位置                                 | 是否付款                                  |
| ------------------------------------ | ----------------------------------------- |
| WebFetch 访问返回 402 的地址         | 是                                        |
| MCP 工具返回 x402 付款请求           | 是                                        |
| 模型网关返回带报价的 402             | 是，要先设 `maxPerSession`，见下文        |
| 子代理、后台任务、hook 调的工具      | 否，子代理自己的模型请求也不付            |
| `deepcode -p`、定时任务、`mcp serve` | 否，没有人能批准                          |
| 给 DeepSeek 等模型厂商充值           | 否，厂商不收加密货币，DeepCode 也改变不了 |

能付款的程序是命令行、桌面端和 `deepcode app-server`。**VS Code 和其他通过 LSP 接入的编辑器不付款**：编辑器扩展有体积上限，没有带上付款代码。在那里即使打开了 `payments.enabled`，402 也只是普通错误。

## 配置

写在**用户**设置 `~/.deepcode/settings.json` 里。项目里的 `payments` 和 `--settings` 传入的 `payments` 一律无效，所以仓库不能替你打开付款或提高上限。

```json
{
  "payments": {
    "enabled": true,
    "networks": ["eip155:84532"],
    "payer": "0x你的付款地址",
    "signerCommand": "~/.config/deepcode-pay/sign.sh",
    "maxPerPayment": "0.05",
    "maxPerDay": "1"
  }
}
```

| 字段            | 说明                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------- |
| `enabled`       | 必须是 `true`                                                                                                         |
| `networks`      | `eip155:84532` 是 Base Sepolia 测试网（默认），`eip155:8453` 是 Base 主网，**真钱**。多个网络都能付时按这里的顺序优先 |
| `payer`         | 付款地址，要和签名器用的钱包一致                                                                                      |
| `signerCommand` | 签名程序，必须是绝对路径或 `~/` 开头，可以带参数。不经过 shell，所以 `$HOME`、`\|`、`;` 都只是普通字符                |
| `maxPerPayment` | 单笔上限，单位 USDC，写成字符串，最多 6 位小数                                                                        |
| `maxPerDay`     | 任意连续 24 小时的总上限，所有网络、项目和会话合计。不是自然日                                                        |
| `maxPerSession` | 可选。一个会话付给模型网关的总上限。不设就不给模型请求付款                                                            |

`payer`、`signerCommand`、`maxPerPayment` 和 `maxPerDay` 缺任何一项都不会付款。`deepcode payments status` 会告诉你缺什么。

### 签名器

DeepCode 启动 `signerCommand`，把 EIP-712 数据（JSON）写进它的标准输入，期待标准输出只有一个 `0x` 开头的 65 字节签名。它：

- 在你的主目录里运行，只有 `HOME`、`PATH`（系统目录）、`LANG`、`TMPDIR` 和用户名这几个环境变量，没有终端，所以不能在终端里问你密码；
- 要在 60 秒内完成，超时会被强制结束，这一笔不付；
- 打印的错误不会显示出来，因为钱包工具的错误里可能有敏感信息。

下面用 [Foundry](https://www.getfoundry.sh/) 的 `cast` 和加密的 keystore 做例子。命令参数来自[官方文档](https://www.getfoundry.sh/reference/cast/wallet/sign)，但我们没有装 `cast` 实际跑过。

```sh
#!/bin/sh
# ~/.config/deepcode-pay/sign.sh
set -eu
umask 077
data=$(mktemp)
trap 'rm -f "$data"' EXIT
cat > "$data"
"$HOME/.foundry/bin/cast" wallet sign --data --from-file "$data" \
  --keystore "$HOME/.foundry/keystores/deepcode-pay" \
  --password-file "$HOME/.config/deepcode-pay/password"
```

然后 `chmod 700 ~/.config/deepcode-pay/sign.sh`，密码文件 `chmod 600`。

`cast` 也支持 `--ledger` 和 `--trezor`。用硬件钱包时每一笔都要在设备上再确认一次，比密码文件安全得多。

先单独试一下签名器。这段数据不是付款，签了也没有用处：

```sh
echo '{"types":{"EIP712Domain":[{"name":"name","type":"string"}],"Test":[{"name":"text","type":"string"}]},"primaryType":"Test","domain":{"name":"DeepCode signer test"},"message":{"text":"hello"}}' \
  | env -i HOME="$HOME" PATH=/usr/bin:/bin ~/.config/deepcode-pay/sign.sh
```

应该只打印一行 `0x` 加 130 个十六进制字符。

## 在测试网上试一遍

这些步骤要你自己做，DeepCode 不会替你创建钱包或领币。

1. 装好 Foundry，新建一个**专门**用来付款的钱包。不要用已经有资产的钱包：

   ```sh
   mkdir -p ~/.foundry/keystores
   cast wallet new ~/.foundry/keystores deepcode-pay
   ```

   它会要你设一个密码，然后显示地址。把密码写进上面脚本用的密码文件。

2. 领测试用的 USDC：[Coinbase CDP 水龙头](https://portal.cdp.coinbase.com/products/faucet)或 [Circle 水龙头](https://faucet.circle.com/)，网络选 Base Sepolia。不需要 ETH，付款人不付 gas。

3. 在另一个目录启动 x402 官方的[收费示例服务](https://github.com/x402-foundation/x402/tree/main/examples/typescript/servers/express)。`EVM_ADDRESS` 填你的另一个地址，用来收款。它监听 `http://localhost:4021`，会连接 `.env-local` 里的公开测试 facilitator。

4. 按上文写好配置，运行 `deepcode payments status`，确认显示 `Payments: on` 和 `Base Sepolia (testnet)`。

5. 启动 `deepcode`，让它用 WebFetch 读 `http://localhost:4021/weather`。你会看到批准提示。核对金额、网络和收款地址，再输入 `y`。

6. 运行 `deepcode payments history`，再到 [sepolia.basescan.org](https://sepolia.basescan.org) 查付款地址，确认链上记录一致。

HTTP 地址只有本机回环地址可以，而且只限测试网；其他地址都要 HTTPS。

## 批准时看什么

提示里的文字全部由 DeepCode 自己写，服务器的说明不会出现。引号里的网址是例外：跳转之后，域名后面的部分由服务器决定，不要把它当成说明来读。

```text
Pay 0.01 USDC on Base Sepolia (testnet) to 0x2096…（完整地址） for "https://api.example.com/data".
Paid from 0x857b…（完整地址）. It cannot be undone. Last 24 hours: 0 of 1 USDC used.
```

主网会写明 `REAL MONEY`。不管客户端的按钮怎么写，一次批准只算这一笔，不会写进规则。`permissions.deny` 里写 `payment.send` 可以全部拒绝，写 `payment.send(domain:example.com)` 可以拒绝某个网站；写进 `allow` 没有作用。

付款前 DeepCode 已经检查过：资产是该网络的官方 USDC 合约，网络在你的列表里，金额在上限内，报价对应的正是刚才请求的地址或工具。任何一条不满足就直接拒绝，不会来问你。

## 按次收费的模型网关

有的网关不用充值，每次模型请求收一点钱。一轮对话会发很多次请求，逐笔批准没法用，所以这里改成**会话额度**：第一次遇到 402 时问你一次，之后在额度内自动付。

```json
{
  "providers": {
    "deepseek": { "baseURL": "https://gateway.example.com/v1", "apiKeyEnv": "GATEWAY_KEY" }
  },
  "payments": { "maxPerSession": "0.5" }
}
```

`payments` 里的其他字段照旧要写。`GATEWAY_KEY` 必须有值，网关不需要 key 时随便填一个；不要把真的 DeepSeek key 发给别人的网关，所以这里换了一个环境变量名。我们没有找到可以推荐的网关，也没有和任何真实网关对接过。

提示会写明域名、总额度、单笔上限、网络和收款地址：

```text
Let this session pay for model requests to https://gateway.example.com without asking each time:
up to 0.5 USDC in total and 0.05 USDC per request, on Base Sepolia (testnet) to 0x2096…（完整地址）.
```

- 只对这个会话、这个域名和这个收款地址有效。其中任何一项变了，或者你改了上限，都会重新问。
- 批准只在内存里，DeepCode 退出就作废，最长 24 小时。额度按会话累计：重新打开同一个会话要重新批准，但已经花掉的仍然算在里面。
- `maxPerPayment` 和 `maxPerDay` 照样有效。**额度用完就停**，不会问你要不要加。
- `dontAsk`、`plan` 模式和 `permissions.deny` 在额度内也会拒绝付款。
- 同一次模型请求最多付一次。付款后网关报错、断线或者仍要付款时会停下来，并告诉你钱可能已经花了。
- 只有主对话和它的自动压缩会付款。子代理、`/compact`、`/recap`、`/init` 和 auto 模式的判断请求不付款，遇到 402 会失败。

## 付款之后

```sh
deepcode payments status          # 配置是否可用、上限、已用
deepcode payments history         # 最近 20 笔
deepcode payments history 100
deepcode payments history --json
```

| 状态          | 意思                                   | 是否占用上限 |
| ------------- | -------------------------------------- | ------------ |
| `settled`     | 服务器说已结算                         | 是           |
| `unconfirmed` | 已发出，但服务器没有确认，或者连接断了 | 是           |
| `failed`      | 服务器说没收到钱，但它手里有签名       | 是           |
| `signed`      | 签名后程序中断，不知道有没有发出       | 是           |
| `reserved`    | 签名前程序中断                         | 是           |
| `released`    | 没有发出，没花钱                       | 否           |

**“服务器说”不等于链上事实。** 签名一旦发出，对方在过期前都可能拿它收款（最长 10 分钟），所以除了 `released` 都算已花，签名过期 24 小时后才不再占用上限。对结果有疑问时，到区块浏览器查付款地址。

同一个请求在上一笔签名过期前不会再付。过期后如果再试，批准提示会说明上一笔没有得到确认。

付款途中按停止时，命令行会提示钱可能已经花了；桌面端目前不显示这条提示，请查 `deepcode payments history`。

账本在 `~/.deepcode/payments/ledger.jsonl`，不含签名，也不记网址里的查询参数。它损坏时 DeepCode 会拒绝付款，而不是当作没花过钱。如果设了 `DEEPCODE_HOME`，app-server 用那个目录下的配置和账本，两处的上限分开计算。这时 `deepcode payments` 显示的也是那个目录；要看命令行自己的账本，用 `env -u DEEPCODE_HOME deepcode payments status`。

## 风险

- **能运行你的签名器的程序，都能绕过这里的所有限制。** 上限和批准由 DeepCode 执行，签名器自己不知道。agent 的 Bash 命令也是这样的程序：你批准的命令、`bypassPermissions` 下的命令都可能调用它。请这样降低风险：
  - 用专门的钱包，只放输得起的小额；
  - 优先用硬件钱包，或者会弹窗确认的签名器；
  - 不要在 `danger-full-access` 沙箱模式下打开付款；
  - 用密码文件时，让沙箱里的命令读不到钥匙：

    ```json
    { "sandbox": { "filesystem": { "denyRead": ["~/.foundry", "~/.config/deepcode-pay"] } } }
    ```

    这只管 Bash，不管 Read 工具。

- **付了钱不保证拿到东西。** 付款不可撤销，协议没有退款。
- **付款会公开。** 金额、双方地址和时间都在链上。
- **账本是本机文件。** 能写它的程序可以抹掉已用额度。默认沙箱不允许 Bash 写这个目录，除非工作区包含它，所以不要在主目录里直接启动 `deepcode`。

## 关闭

把 `payments.enabled` 改成 `false` 或删掉 `payments`，新会话立即生效，已经打开的 CLI 要重启。之后 402 又只是普通错误。

关闭不会作废已经发出的签名。它们最多 10 分钟后过期；如果担心，把钱包里的 USDC 转走。

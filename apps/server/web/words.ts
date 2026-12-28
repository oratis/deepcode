// The page speaks the language of the browser: Chinese, or else English. The
// English text is the key.

const ZH = {
  'All sessions': '全部会话',
  'New session': '新会话',
  Folder: '文件夹',
  Start: '开始',
  'Needs you': '等你处理',
  Sessions: '会话',
  'No sessions yet.': '还没有会话。',
  'Untitled session': '未命名会话',
  'Runs now': '运行中',
  Failed: '失败',
  Finished: '已完成',
  Send: '发送',
  Stop: '停止',
  Message: '消息',
  'Ask DeepCode to change something': '让 DeepCode 改点什么',
  'Say something to the running turn': '给正在运行的回合补充一句',
  Mode: '模式',
  'Mode from the settings': '按设置的模式',
  'Ask before changes': '改动前询问',
  'Accept edits': '自动接受编辑',
  'Plan only': '只做计划',
  'Allow once': '允许一次',
  'Always allow {rule}': '始终允许 {rule}',
  Deny: '拒绝',
  Answer: '回答',
  'Your own answer': '自己写答案',
  'DeepCode wants to use {tool}': 'DeepCode 要使用 {tool}',
  'Another window runs this session.': '这个会话由另一个窗口操作。',
  'Take over': '接管',
  'The line is down. Trying again…': '连接断开，正在重试……',
  'Some output was lost while the line was down.': '断线期间有部分输出没有收到。',
  'Written by the agent of another session:': '由另一个会话的代理所写：',
  Thinking: '思考过程',
  Result: '结果',
  Good: '良好',
  'Not quite good': '略有不足',
  Bad: '较差',
  'Still running': '仍在运行',
  'The model now gets a summary of what came before.': '从这里起，模型得到的是之前内容的摘要。',
  'Old tool output no longer goes to the model.': '旧的工具输出不再发给模型。',
  'The turn that ran had already ended.': '那个回合已经结束了。',
  'Open the address that `deepcode web` printed.': '请打开 `deepcode web` 打印出来的地址。',
  'Decide automatically': '自动判断',
  'Never ask': '从不询问',
  'Skip approvals': '跳过审批',
  'Nothing runs, and nothing waits for you.': '没有正在运行的会话，也没有事情等你处理。',
  'Nothing waits for you in this session.': '这个会话里没有事情等你处理。',
  'A payment can only be allowed on the computer itself.': '付款只能在电脑上批准。',
  Name: '名称',
  'Pair this device': '配对这台设备',
  'This device can then answer what your sessions ask, and stop them. Nothing else.':
    '配对后，这台设备可以回答会话的提问和审批，也可以停止会话，除此之外什么都做不了。',
  'To take that back: deepcode web forget': '收回权限：deepcode web forget',
  'This link is not good any more. Get a new one: deepcode web pair':
    '这个链接已经失效。重新生成：deepcode web pair',
  'DeepCode did not answer. Try again.': 'DeepCode 没有回应，请重试。',
  'This device is not paired.': '这台设备还没有配对。',
  'This device is not paired any more.': '这台设备已不再配对。',
  'Open the link that `deepcode web pair` prints.': '请打开 `deepcode web pair` 打印出来的链接。',
} as const;

export type Word = keyof typeof ZH;

const chinese = navigator.language.toLowerCase().startsWith('zh');
export const language = chinese ? 'zh-CN' : 'en';

export function t(word: Word, values: Record<string, string> = {}): string {
  return (chinese ? ZH[word] : word).replace(
    /\{(\w+)\}/g,
    (whole, name: string) => values[name] ?? whole,
  );
}

// UI 进程共享配置操作租约。非等待获取避免 profileQueue -> lease 与 lease -> profileQueue 的死锁。
let holder: number = 0;
let nextToken: number = 0;
// 预热、预览、自动检查和模式提交可向一次连接请求交接。手动切换、恢复等仍立即互斥。
let passiveHolder: boolean = false;
let pendingConnection: (() => void) | null = null;

interface ProfileLeaseWaiter {
  allowConnectionWait: boolean;
  grant: (token: number) => void;
}

// 身份变更类操作（模式重载、桌面设置重载等）需要等待当前提交完成，
// 而不是把 busy 暴露给用户。等待者只在持有者释放时同步交接令牌，
// 不会在仓库队列内部等待，避免 queue -> lease 反向等待死锁。
let leaseWaiters: Array<ProfileLeaseWaiter> = [];

// ChangeProxy 已发送但索引尚未提交期间，只阻止后续重载/连接抢读旧选择。
// 不独占写租约，仓库仍可正常提交，其他组和显式配置切换也不被串行化。
let selectionCommits: number = 0;

export function beginSelectionCommit(): () => void {
  selectionCommits++;
  let finished = false;
  return (): void => {
    if (finished) return;
    finished = true;
    selectionCommits--;
    grantNextLease();
  };
}

function nextLeaseToken(): number {
  nextToken = nextToken >= Number.MAX_SAFE_INTEGER ? 1 : nextToken + 1;
  return nextToken;
}

export function tryAcquireProfileLease(passive: boolean = false): number {
  if (holder !== 0 || (passive && selectionCommits > 0)) return 0;
  holder = nextLeaseToken();
  passiveHolder = passive;
  return holder;
}

/**
 * 等待并获取独占配置租约，供会改变内核运行身份的操作与节点选择持久化串行化。
 * 超时返回 0，不会抢占或释放其他持有者的令牌。
 */
export function acquireProfileLeaseWait(timeoutMs: number = 30000, allowConnectionWait: boolean = false): Promise<number> {
  if (holder === 0 && selectionCommits === 0 && leaseWaiters.length === 0) {
    holder = nextLeaseToken();
    passiveHolder = allowConnectionWait;
    return Promise.resolve(holder);
  }
  return new Promise<number>((resolve: (token: number) => void): void => {
    let settled = false;
    let timer: number = 0;
    const waiter: ProfileLeaseWaiter = {
      allowConnectionWait: allowConnectionWait,
      grant: (token: number): void => {
        if (settled) return;
        settled = true;
        if (timer !== 0) clearTimeout(timer);
        resolve(token);
      }
    };
    timer = setTimeout((): void => {
      if (settled) return;
      settled = true;
      const index = leaseWaiters.indexOf(waiter);
      if (index >= 0) leaseWaiters.splice(index, 1);
      resolve(0);
    }, timeoutMs);
    leaseWaiters.push(waiter);
  });
}

export function ownsProfileLease(token: number): boolean {
  return token !== 0 && holder === token;
}

export function releaseProfileLease(token: number): void {
  // 只允许持有者释放，过期/重复释放不能打断新操作。
  if (!ownsProfileLease(token)) return;
  holder = 0;
  passiveHolder = false;
  grantNextLease();
}

function grantNextLease(): void {
  if (holder !== 0 || selectionCommits > 0) return;
  while (leaseWaiters.length > 0) {
    const waiter = leaseWaiters.shift();
    if (waiter === undefined) break;
    holder = nextLeaseToken();
    passiveHolder = waiter.allowConnectionWait;
    waiter.grant(holder);
    return;
  }
  const wake = pendingConnection;
  if (wake !== null) {
    // 同步把新令牌交给连接，避免下一次列表刷新或另一项自动检查插队。
    pendingConnection = null;
    wake();
  }
}

/** 仅在连接门内、仓库队列外等待。超时撤销等待者，不强制释放任何进行中的写入。 */
export function acquireConnectionLease(timeoutMs: number = 12000): Promise<number> {
  if (holder === 0 && selectionCommits === 0) return Promise.resolve(tryAcquireProfileLease());
  if ((holder !== 0 && !passiveHolder && selectionCommits === 0) || pendingConnection !== null) return Promise.resolve(0);
  return new Promise<number>((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const accept = (): void => {
      clearTimeout(timer);
      // 设备休眠可能延迟计时器，过期请求不应在唤醒后再启动。
      resolve(Date.now() < deadline ? tryAcquireProfileLease() : 0);
    };
    const timer = setTimeout(() => {
      if (pendingConnection === accept) {
        pendingConnection = null;
        resolve(0);
      }
    }, timeoutMs);
    pendingConnection = accept;
  });
}

// 仅供代理列表预览读取：不在仓库队列或持有租约的路径里调用。
// 冷启动预热、后台释放与配置更新是合法的短暂占用，不应立即展示加载失败。
export async function waitForPreviewReadLease(isCurrent: () => boolean,
  pause: (ms: number) => Promise<void> = (ms: number): Promise<void> =>
    new Promise<void>((resolve: () => void) => setTimeout(resolve, ms)),
  maxAttempts: number = 100): Promise<number> {
  for (let i = 0; i < maxAttempts && isCurrent(); i++) {
    const token = tryAcquireProfileLease(true);
    if (token !== 0) return token;
    if (i + 1 < maxAttempts) await pause(150);
  }
  return 0;
}

// A delay run may outlive the 20-second offline warm-core window. Unlike the
// exclusive profile mutation lease, a probe-use guard does not block connecting
// or switching profiles; it only prevents idle cleanup from destroying the core.
let delayProbeUsers: number = 0;

export function beginDelayProbeUse(): void { delayProbeUsers++; }
export function endDelayProbeUse(): void { delayProbeUsers = Math.max(0, delayProbeUsers - 1); }
export function hasActiveDelayProbes(): boolean { return delayProbeUsers > 0; }

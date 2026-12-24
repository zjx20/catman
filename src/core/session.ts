/**
 * 会话状态机 —— 核心规则:
 *  - 距上次活动 < 超时(默认 1h)→ 继续当前会话
 *  - 超时且提醒已实际发出后开新会话;未提醒就继续旧会话
 *  - touch() 把会话当作刚刚活动过 —— `/继续` 就是这么消化的,不必起任何回合
 *  - 超时到点尝试提醒,发送确认绑定具体会话及闲置周期
 *  - 离开的会话不丢:归档进每用户的 history(新→旧,上限 HISTORY_LIMIT),
 *    switchTo() 按 id 前缀切回其中一段 —— 微信只有一个聊天窗,这是唯一的
 *    「多话题并行」出路
 *
 * 决策逻辑是纯函数(decide),便于用假时钟单测;持久化、时钟、每用户超时
 * 都通过依赖注入。
 *
 * **本模块不认识任何指令词汇。** decide() 只收 userKey —— 连"用户说了 /继续"这种
 * 布尔标记都不需要:网关的分拣节点按到达顺序线性处理一批消息,`/继续` 在那里被
 * touch() 消化掉,后面的话自然命中「未超时 → resume」。状态机只管状态。
 *
 * 状态按 **userKey**(`<channel>:<accountId>:<userId>`,见 identity.ts)索引,
 * 而不是渠道内的裸 userId —— 两份凭据下可能出现同一个 from_user_id。
 */

import { parseUserKey } from "./identity.js";

/** 一段会话的引用:切换/列表所需的全部信息。 */
export interface SessionRef {
  /** Claude 会话 id。SDK 的 resume 不 fork,同一段对话的 id 稳定不变。 */
  sessionId: string;
  /** 该会话最近一次活动时间戳(ms)。 */
  lastActive: number;
  /** 会话首条用户消息的开头,列表展示时当"主题"用。 */
  hint?: string;
}

type Choice = import("./execution/contexts.js").EngineChoice;
export interface UserState {
  draft?: Choice;
  /** 当前会话;/新会话 之后为空,直到下一个回合 record()。 */
  current?: SessionRef;
  /** 当前空闲周期内是否已推送过超时提醒。 */
  reminded: boolean;
  /** Actual channel delivery; an old reminded=true alone is not delivery evidence. */
  reminderDelivery?: { sessionId: string; lastActive: number; sentAt: number };
  /**
   * 这个用户最近一次被告知过的 release sha(全长)。见 gateway 的懒注入。
   *
   * **可选字段,只增不改** —— 老版本的 `isUserState` 不认识它但也不拒绝多余字段,
   * 所以回滚之后旧代码照样读得懂这份盘;而新代码遇到没有这个字段的旧盘,
   * 当作"没告知过"、多注入一次,没有别的后果。这是自进化那条
   * "新代码读得懂旧盘、旧代码也读得懂新盘"的硬约束在这里的落点。
   */
  seenReleaseSha?: string;
  /** 最近离开的会话,新→旧,不含 current。供「/切换会话」找回。 */
  history: SessionRef[];
}

/**
 * history 的条数上限。超出后最老的被挤掉 —— 挤掉的那段并没有被删除
 * (JSONL 还在磁盘上,由保留期清理管),只是从"能凭 id 切回"的名单里退场。
 */
export const HISTORY_LIMIT = 10;

/** 持久化格式:userKey → 状态。 */
export type StateMap = Record<string, UserState>;

export interface StateStore {
  load(): StateMap;
  save(state: StateMap): void;
}

/** 内存实现,用于测试。 */
export class InMemoryStore implements StateStore {
  constructor(private data: StateMap = {}) {}
  load(): StateMap {
    return structuredClone(this.data);
  }
  save(state: StateMap): void {
    this.data = structuredClone(state);
  }
}

export interface Decision {
  /** 是否开启新会话(true 时不 resume)。 */
  isNew: boolean;
  /** 需要恢复的会话 id(isNew 为 false 时有值)。 */
  resumeSessionId?: string;
  /** 已实际提醒过、现在将离开的旧会话。 */
  expiredSession?: SessionRef;
}


/** switchTo() 的结果。文案由调用方组织,这里只给结论与素材。 */
export type SwitchResult =
  /** 切换成功:to 已成为当前会话;from 是切换前的当前会话(若有,已归档)。 */
  | { kind: "switched"; to: SessionRef; from?: SessionRef }
  /**
   * 目标就是当前会话,无事发生(仅刷新时钟)。
   * revived:刷新之前它其实已经超时了 —— 这一下不是空操作,而是把它救了回来。
   */
  | { kind: "already-current"; current: SessionRef; revived: boolean }
  /** 没有任何会话的 id 以给定前缀开头。 */
  | { kind: "not-found" }
  /** 前缀太短,命中多段历史会话。 */
  | { kind: "ambiguous"; matches: SessionRef[] }
  /** 命中的会话记录已不在磁盘上(isAlive 判死),条目已从 history 剔除。 */
  | { kind: "gone"; refs: SessionRef[] };

export interface SessionManagerOptions {
  store: StateStore;
  /** 默认超时时长;timeoutMsFor 未给出某用户的值时用它。 */
  timeoutMs: number;
  /** 时钟,默认 Date.now;测试可注入。 */
  now?: () => number;
  /** 每用户超时时长。和 now 一样是注入式,让状态机不必知道配置层的存在。 */
  timeoutMsFor?: (userKey: string) => number;
}

function isSessionRef(v: unknown): v is SessionRef {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o["sessionId"] === "string" && typeof o["lastActive"] === "number";
}

/** 加载时的形态校验。不认识的(含旧版扁平格式)一律丢弃,不迁移。 */
function isUserState(v: unknown): v is UserState {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  if (typeof o["reminded"] !== "boolean") return false;
  if (!Array.isArray(o["history"]) || !o["history"].every(isSessionRef)) return false;
  return o["current"] === undefined || isSessionRef(o["current"]);
}

function cloneRef(ref: SessionRef): SessionRef {
  return { ...ref };
}

export class SessionManager {
  private readonly states = new Map<string, UserState>();
  private readonly store: StateStore;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly timeoutMsFor: ((userKey: string) => number) | undefined;

  constructor(opts: SessionManagerOptions) {
    this.store = opts.store;
    this.timeoutMs = opts.timeoutMs;
    this.now = opts.now ?? Date.now;
    this.timeoutMsFor = opts.timeoutMsFor;
    let dropped = 0;
    for (const [userKey, st] of Object.entries(this.store.load())) {
      // 不是合法 userKey、或形态对不上的条目直接丢弃(例如旧版本的存储格式)。
      // 本程序不认识历史格式,也不迁移它 —— 丢掉无法识别的会话引用,
      // 换取代码里没有任何格式分支。
      if (!parseUserKey(userKey) || !isUserState(st)) {
        dropped += 1;
        continue;
      }
      this.states.set(userKey, st);
    }
    if (dropped) {
      console.warn(`[session] 丢弃了 ${dropped} 条无法识别的会话状态(非 userKey 或旧格式)`);
    }
  }

  /** 该用户的超时时长。未注入解析器时用全局默认。 */
  private timeoutFor(userKey: string): number {
    return this.timeoutMsFor?.(userKey) ?? this.timeoutMs;
  }

  /**
   * 决定 resume 还是新开会话。纯读,不改状态。
   * 状态的更新在 agent 跑完拿到真实 sessionId 后由 record() 完成。
   *
   * 规则是 —— **未确认超时就续上**。`/继续` 不需要在这里露面:它由网关的
   * 分拣节点用 `touch()` 消化,把时钟拨到现在并清除发送确认。
   * 一批消息按到达顺序线性处理,所以"先续上、后说话"的先后是天然成立的,
   * 不必把"用户说了 /继续"这件事一路传到状态机里来。
   */
  decide(userKey: string): Decision {
    const st = this.states.get(userKey), cur = st?.current;
    if (!cur) return { isNew: true };
    if (this.now() - cur.lastActive < this.timeoutFor(userKey) || !this.reminderDelivered(st!)) {
      return { isNew: false, resumeSessionId: cur.sessionId };
    }
    return { isNew: true, expiredSession: cloneRef(cur) };
  }

  private reminderDelivered(st: UserState): boolean {
    const proof = st.reminderDelivery;
    return st.reminded && !!st.current && proof?.sessionId === st.current.sessionId && proof.lastActive === st.current.lastActive && Number.isFinite(proof.sentAt);
  }

  /** A late receipt must not expire a different session or a newly active idle cycle. */
  markReminderDelivered(userKey: string, expected: SessionRef): boolean {
    const st = this.states.get(userKey), cur = st?.current;
    if (!cur || cur.sessionId !== expected.sessionId || cur.lastActive !== expected.lastActive || this.now() - cur.lastActive < this.timeoutFor(userKey)) return false;
    st!.reminded = true;
    st!.reminderDelivery = { sessionId: cur.sessionId, lastActive: cur.lastActive, sentAt: this.now() };
    this.persist(); return true;
  }

  /** 该用户当前的空闲时长(ms);没有当前会话返回 undefined。供 /状态 使用。 */
  idleMsOf(userKey: string): number | undefined {
    const cur = this.states.get(userKey)?.current;
    return cur ? this.now() - cur.lastActive : undefined;
  }

  /** 当前会话的引用副本;没有则 undefined。 */
  currentOf(userKey: string): SessionRef | undefined {
    const cur = this.states.get(userKey)?.current;
    return cur ? cloneRef(cur) : undefined;
  }

  /** 历史会话的引用副本,新→旧,不含当前。 */
  historyOf(userKey: string): SessionRef[] {
    return (this.states.get(userKey)?.history ?? []).map(cloneRef);
  }

  /**
   * 把会话当作刚刚活动过:刷新时间戳并重置提醒标记,sessionId 不动。
   * 供「纯 /继续」保活会话 —— 不起回合,之后的消息在 decide() 里自然命中
   * 「未超时 → resume」。没有可续的会话时返回 false,由调用方告知用户。
   */
  touch(userKey: string): boolean {
    const st = this.states.get(userKey);
    if (!st?.current) return false;
    st.current.lastActive = this.now();
    st.reminded = false;
    this.persist();
    return true;
  }

  /**
   * 这个用户是否已经被告知过 `sha` 这个版本。
   *
   * 判据只看用户不看会话:标记存在 `UserState` 上,而 `current` 要等回合跑完
   * `record()` 才有 —— 回合**开始**时新会话根本没有 SessionRef 可查。
   * "新会话也该被告知"那一半由调用方用 `isNew` 判,不塞进这里,
   * 免得这个方法既要认用户又要认会话。
   */
  hasSeenRelease(userKey: string, sha: string): boolean {
    return this.states.get(userKey)?.seenReleaseSha === sha;
  }

  // 新会话首轮还没有原生 ID，先在用户路由状态里保存这一次选择。
  draftFor(key:string) { return this.states.get(key)?.draft; }
  setDraft(key:string, choice?:Choice) {
    const state:UserState = this.states.get(key) ?? {reminded:false,history:[]};
    state.draft = choice;
    this.states.set(key,state);
    this.persist();
  }

  /** 旧版曾将同一聊天的不同引擎列成多段对话。保留前台及最近一条历史引用。 */
  coalesce(resolve:(key:string,id:string)=>string):void {
    let changed=false;
    for (const [key,state] of this.states) {
      const seen = new Set<string>();
      const canonical = (ref:SessionRef)=>{
        const id=resolve(key,ref.sessionId);
        if (id!==ref.sessionId) {
          if (state.reminderDelivery?.sessionId===ref.sessionId) state.reminderDelivery.sessionId=id;
          ref.sessionId=id;
          changed=true;
        }
        if (seen.has(id)) { changed=true; return false; }
        seen.add(id);
        return true;
      };
      if (state.current) canonical(state.current);
      state.history=state.history.filter(canonical);
    }
    if (changed) this.persist();
  }

  /**
   * 记下"已告知过这个版本",返回**上一次**告知的是哪个(没有则 undefined)。
   *
   * 返回旧值是为了让提示能说成"现在跑的是 X,上一回合还是 Y" —— 只说新值的话,
   * 读的人分不清这是"刚升级了"还是"一直就是这个"。
   *
   * 在回合**开始**时调用,不等回合成功。回合失败时这一条就白说了,但重复注入
   * 一行字的代价,远小于"标记漏记导致每一轮都注入"。
   */
  markReleaseSeen(userKey: string, sha: string): string | undefined {
    const st = this.states.get(userKey) ?? { reminded: false, history: [] };
    const prev = st.seenReleaseSha;
    st.seenReleaseSha = sha;
    this.states.set(userKey, st);
    this.persist();
    return prev;
  }

  /**
   * agent 处理完后记录本轮 sessionId,刷新活动时间并重置提醒标记。
   * id 与当前会话不同(新会话)时,原当前会话归档进 history;
   * hint 只在建立新会话时记下 —— 它代表"这段对话是聊什么的",不逐轮覆盖。
   */
  record(userKey: string, sessionId: string, hint?: string): void {
    const st = this.states.get(userKey) ?? { reminded: false, history: [] };
    if (st.current?.sessionId === sessionId) {
      st.current.lastActive = this.now();
    } else {
      if (st.current) this.pushHistory(st, st.current);
      // 该 id 若还躺在 history 里(如切换后的第一轮),移除以免同一段会话双列。
      st.history = st.history.filter((h) => h.sessionId !== sessionId);
      st.current = {
        sessionId,
        lastActive: this.now(),
        ...(hint ? { hint } : {}),
      };
    }
    st.reminded = false;
    this.states.set(userKey, st);
    this.persist();
  }

  /**
   * 记录一个**后台回合**(会话已被切走)的产出。
   *
   * 与 record() 的区别是它**绝不动 current**:后台回合结束时,前台早就是别的
   * 会话了,写 current 等于把用户刚切过去的那段顶掉。按 sessionId 找位置 ——
   * 已在 history 里就刷新时间,不在就插进去(新会话的第一轮被切走时,
   * sessionId 要等回合跑完才存在,那时它还没进过任何名单)。
   *
   * 用户切走之后又切回来的情况也照顾到了:那时它就是 current,直接刷新时间。
   */
  archiveTurn(userKey: string, sessionId: string, hint?: string): void {
    const st = this.states.get(userKey) ?? { reminded: false, history: [] };
    if (st.current?.sessionId === sessionId) {
      st.current.lastActive = this.now();
      st.reminded = false;
    } else {
      const existing = st.history.find((h) => h.sessionId === sessionId);
      if (existing) existing.lastActive = this.now();
      else this.pushHistory(st, { sessionId, lastActive: this.now(), ...(hint ? { hint } : {}) });
    }
    this.states.set(userKey, st);
    this.persist();
  }

  /**
   * 结束当前会话并归档进 history(/新会话 的核心动作)。
   * 返回被归档的会话引用,供调用方在确认语里教用户怎么切回来;
   * 没有当前会话时返回 undefined,不动任何状态。
   */
  archiveCurrent(userKey: string): SessionRef | undefined {
    const st = this.states.get(userKey);
    if (st?.draft) this.setDraft(userKey);
    if (!st?.current) return undefined;
    const ref = st.current;
    this.pushHistory(st, ref);
    delete st.current;
    st.reminded = false;
    this.persist();
    return cloneRef(ref);
  }

  /**
   * 按 id 前缀(大小写不敏感)切换到某段历史会话。
   * 成功时目标成为当前会话(活动时间刷新为现在),原当前会话归档进 history ——
   * 之后的消息在 decide() 里自然命中「未超时 → resume」,不需要额外标记。
   *
   * isAlive 判断某段会话的记录是否还在(注入式,状态机不认识磁盘)。
   * 命中却判死的条目当场从 history 剔除 —— 记录没了 resume 必然失败,
   * 留着只会把用户再骗一次;歧义也只在活着的条目之间算。不传则视为都活着。
   */
  switchTo(
    userKey: string,
    idPrefix: string,
    isAlive: (ref: SessionRef) => boolean = () => true,
  ): SwitchResult {
    const st = this.states.get(userKey);
    const q = idPrefix.toLowerCase();
    if (!st || !q) return { kind: "not-found" };

    if (st.current && st.current.sessionId.toLowerCase().startsWith(q)) {
      // **和下面 switched 分支一样刷新时钟** —— 这不是可有可无的对称,而是这个
      // 分支唯一的实质动作。decide() 判 resume 的依据只有 lastActive:只回一句
      // "你已经在这段里了"却不动它,用户下一句话照样被判超时、开一段新的,
      // 于是确认语说的和实际发生的正好相反,而且没有任何迹象。
      //
      // 偏偏这是超时之后最常走的一条路:那段会话在 /切换会话 的清单里排在最上面,
      // 还标着「(当前)」—— 想接着聊的人自然就切它。真机上踩到过,人以为切回去了,
      // 实际在跟一段空白上下文说话。
      const revived = this.decide(userKey).isNew;
      st.current.lastActive = this.now();
      st.reminded = false;
      this.persist();
      return { kind: "already-current", current: cloneRef(st.current), revived };
    }
    const matches = st.history.filter((h) => h.sessionId.toLowerCase().startsWith(q));
    if (matches.length === 0) return { kind: "not-found" };

    const alive: SessionRef[] = [];
    const dead: SessionRef[] = [];
    for (const m of matches) (isAlive(m) ? alive : dead).push(m);
    if (dead.length) {
      const deadIds = new Set(dead.map((d) => d.sessionId));
      st.history = st.history.filter((h) => !deadIds.has(h.sessionId));
      this.persist();
    }
    if (alive.length === 0) return { kind: "gone", refs: dead.map(cloneRef) };
    if (alive.length > 1) return { kind: "ambiguous", matches: alive.map(cloneRef) };

    const target = alive[0]!;
    const from = st.current;
    if (from) this.pushHistory(st, from);
    st.history = st.history.filter((h) => h.sessionId !== target.sessionId);
    st.current = { ...target, lastActive: this.now() };
    st.reminded = false;
    this.persist();
    return {
      kind: "switched",
      to: cloneRef(st.current),
      ...(from ? { from: cloneRef(from) } : {}),
    };
  }

  /**
   * 只返回待提醒用户。尝试或排队均不改变会话状态,必须收到实际发送确认。
   */
  dueReminders(): string[] {
    const now = this.now();
    return [...this.states.keys()].filter(userKey => this.pendingReminder(userKey, now));
  }

  dueReminderFor(userKey: string): SessionRef | undefined {
    const current = this.pendingReminder(userKey, this.now());
    return current && cloneRef(current);
  }

  private pendingReminder(userKey: string, now: number): SessionRef | undefined {
    const st = this.states.get(userKey);
    if (st?.current && !this.reminderDelivered(st) &&
        now - st.current.lastActive >= this.timeoutFor(userKey)) return st.current;
    return undefined;
  }

  /**
   * 剔除已被清理(JSONL 已删)的会话 id:当前会话、历史里的条目都要清,
   * 否则 /切换会话 会把用户领到一段 resume 必然失败的死会话上。
   * 清空后的条目整个删除,state.json 不留空壳。
   */
  dropSessionIds(sessionIds: Iterable<string>): void {
    const dead = new Set(sessionIds);
    if (!dead.size) return;
    let changed = false;
    for (const [userKey, st] of this.states) {
      if (st.current && dead.has(st.current.sessionId)) {
        delete st.current;
        changed = true;
      }
      const kept = st.history.filter((h) => !dead.has(h.sessionId));
      if (kept.length !== st.history.length) {
        st.history = kept;
        changed = true;
      }
      if (!st.current && st.history.length === 0) {
        this.states.delete(userKey);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  /** 当前所有用户状态快照(dashboard 用)。 */
  snapshot(): StateMap {
    const out: StateMap = {};
    for (const [k, v] of this.states) {
      out[k] = {
        reminded: v.reminded,
        history: v.history.map(cloneRef),
        ...(v.current ? { current: cloneRef(v.current) } : {}),
      };
    }
    return out;
  }

  /** 归档并去重:同 id 的旧条目移除,新的插到最前,超限挤掉最老的。 */
  private pushHistory(st: UserState, ref: SessionRef): void {
    st.history = [cloneRef(ref), ...st.history.filter((h) => h.sessionId !== ref.sessionId)].slice(
      0,
      HISTORY_LIMIT,
    );
  }

  private persist(): void {
    const obj: StateMap = {};
    for (const [k, v] of this.states) obj[k] = v;
    this.store.save(obj);
  }
}

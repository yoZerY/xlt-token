import { describe, expect, it, vi } from "vitest";
import { DEFAULT_XLT_TOKEN_CONFIG } from "../../src/config/xlt-token-config.js";
import { MemoryStore } from "../../src/store/memory-store.js";
import type { XltTokenStore } from "../../src/store/xlt-token-store.interface.js";
import { createStpLogic } from "../helpers/setup-stp-logic.js";

function createAlwaysConflictingCasStore(base: MemoryStore): XltTokenStore {
  return {
    get: (key) => base.get(key),
    set: (key, value, ttl) => base.set(key, value, ttl),
    delete: (key) => base.delete(key),
    getAndDelete: (key) => base.getAndDelete(key),
    setIfAbsent: async () => false,
    compareAndSet: async () => false,
    compareAndDelete: async () => false,
    touch: (key, ttl) => base.touch(key, ttl),
    scan: (pattern, options) => base.scan(pattern, options),
  };
}

describe("CAS 有界重试与下线记录异步可靠性", () => {
  it("_addToSessionList 在 CAS 持续冲突时按上限抛出明确错误而非死循环", async () => {
    const base = new MemoryStore();
    const conflictStore = createAlwaysConflictingCasStore(base);
    const { logic } = createStpLogic({ store: conflictStore as unknown as MemoryStore });

    await expect(
      logic._addToSessionList("u1", { device: "pc", token: "t1", loginTime: Date.now() }, 60),
    ).rejects.toThrow(/CAS retry limit \(\d+\) exceeded for addToSessionList\(u1\)/);
  });

  it("kickout 触发 removeFromSessionList 时 CAS 持续冲突会按上限抛出错误", async () => {
    const base = new MemoryStore();
    const { logic: setupLogic } = createStpLogic({ store: base });
    await setupLogic.login("u1", { device: "pc" });

    const conflictStore: XltTokenStore = {
      ...createAlwaysConflictingCasStore(base),
      // 允许 tokenKey 标记 KICK_OUT 成功，仅让 session-list 的 compareAndDelete 失败
      compareAndSet: (key, expected, next, ttl) => base.compareAndSet(key, expected, next, ttl),
      compareAndDelete: async () => false,
    };
    const { logic } = createStpLogic({ store: conflictStore as unknown as MemoryStore });

    await expect(logic.kickout("u1", "pc")).rejects.toThrow(
      /CAS retry limit \(\d+\) exceeded for removeFromSessionList\(u1, pc\)/,
    );
  });

  it("writeOfflineRecord 已被 await：kickout 返回时异步写入已完成", async () => {
    const base = new MemoryStore();
    const delayedStore: XltTokenStore = {
      get: (key) => base.get(key),
      set: async (key, value, ttl) => {
        if (key.includes(":login:offline:")) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return base.set(key, value, ttl);
      },
      delete: (key) => base.delete(key),
      getAndDelete: (key) => base.getAndDelete(key),
      setIfAbsent: (key, value, ttl) => base.setIfAbsent(key, value, ttl),
      compareAndSet: (key, expected, next, ttl) => base.compareAndSet(key, expected, next, ttl),
      compareAndDelete: (key, expected) => base.compareAndDelete(key, expected),
      touch: (key, ttl) => base.touch(key, ttl),
      scan: (pattern, options) => base.scan(pattern, options),
    };

    const { logic } = createStpLogic({
      config: { ...DEFAULT_XLT_TOKEN_CONFIG, offlineRecordEnabled: true },
      store: delayedStore as unknown as MemoryStore,
    });

    const token = await logic.login("u1", { device: "pc" });
    await logic.kickout("u1", "pc");

    // 紧接 kickout 返回立即可查到下线记录，不会因悬空 Promise 读到 null
    const record = await logic.getOfflineRecords(token);
    expect(record).toMatchObject({ reason: "KICK_OUT" });
  });

  it("writeOfflineRecord 写入失败时不会导致未处理拒绝或中断踢人流程", async () => {
    const base = new MemoryStore();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const flakyStore: XltTokenStore = {
      get: (key) => base.get(key),
      set: async (key, value, ttl) => {
        if (key.includes(":login:offline:")) {
          throw new Error("offline store unavailable");
        }
        return base.set(key, value, ttl);
      },
      delete: (key) => base.delete(key),
      getAndDelete: (key) => base.getAndDelete(key),
      setIfAbsent: (key, value, ttl) => base.setIfAbsent(key, value, ttl),
      compareAndSet: (key, expected, next, ttl) => base.compareAndSet(key, expected, next, ttl),
      compareAndDelete: (key, expected) => base.compareAndDelete(key, expected),
      touch: (key, ttl) => base.touch(key, ttl),
      scan: (pattern, options) => base.scan(pattern, options),
    };

    const { logic } = createStpLogic({
      config: { ...DEFAULT_XLT_TOKEN_CONFIG, offlineRecordEnabled: true },
      store: flakyStore as unknown as MemoryStore,
    });

    await logic.login("u1", { device: "pc" });
    await expect(logic.kickout("u1", "pc")).resolves.toBe(true);
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });
});

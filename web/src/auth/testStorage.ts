// A Web Storage stand-in for tests (Node has no sessionStorage), recording every call.
export class MemoryStorage implements Storage {
  private readonly items = new Map<string, string>();
  readonly calls: string[] = [];
  failWrites = false;

  get length() {
    return this.items.size;
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null;
  }
  getItem(key: string) {
    this.calls.push(`get ${key}`);
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.calls.push(`set ${key}`);
    if (this.failWrites) throw new DOMException("quota", "QuotaExceededError");
    this.items.set(key, String(value));
  }
  removeItem(key: string) {
    this.calls.push(`remove ${key}`);
    this.items.delete(key);
  }
  clear() {
    this.items.clear();
  }
  keys() {
    return [...this.items.keys()];
  }
}

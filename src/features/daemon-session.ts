export class EventCursorTracker {
  private value: number | null = null;

  public get current(): number | null {
    return this.value;
  }

  public advance(cursor: number): void {
    this.value = cursor;
  }

  public reset(): void {
    this.value = null;
  }
}

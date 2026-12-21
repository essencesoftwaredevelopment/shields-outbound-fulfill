/**
 * Run `task` now, then again `intervalMs` after each run finishes, until the
 * returned function is called. Runs never overlap, however slow one is
 * (setInterval would start the next on top of it). A failed run does not stop
 * the loop.
 */
export function pollUntilStopped(task: () => Promise<unknown>, intervalMs: number): () => void {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = async () => {
        try {
            await task();
        } catch (error) {
            console.warn("[pollUntilStopped]", error);
        }
        if (!stopped) timer = setTimeout(() => void run(), intervalMs);
    };
    void run();

    return () => {
        stopped = true;
        clearTimeout(timer);
    };
}

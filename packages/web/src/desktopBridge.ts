type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

declare global {
  interface Window {
    __TAURI__?: { core?: { invoke?: Invoke } };
  }
}

function getInvoke() {
  const invoke = window.__TAURI__?.core?.invoke;
  return typeof invoke === 'function' ? invoke : undefined;
}

export const isDesktopApp = () => Boolean(getInvoke());

async function pick(command: string, initial?: string): Promise<string | undefined> {
  try {
    const result = await getInvoke()?.(command, { initial });
    return typeof result === 'string' && result ? result : undefined;
  } catch {
    return undefined;
  }
}

export const pickDirectory = (initial?: string) => pick('pick_directory', initial);
export const pickSkillFolder = (initial?: string) => pick('pick_skill_folder', initial);
export const pickSkillFile = (initial?: string) => pick('pick_skill_file', initial);

/**
 * The client's four mesh players (CX2Data), compiled as X2StateStartUp does:
 *   UI major   UIMajorXMeshPlayer.txt + UIMajorXMeshPlayer_INT.txt     (INT_RESOURCE_DEVIDE)
 *   UI minor   UIMinorXMeshPlayer.txt                                  (the _INT line is commented out)
 *   game major GameMajorXMeshPlayer.txt + GameMajorXMeshPlayer_INT.txt
 *   game minor GameMinorXMeshPlayer.txt                                (the _INT line is commented out)
 * Each OpenScriptFile adds templets to the same player (a later name replaces an earlier one).
 */
import { compileXMeshPlayerScript, type XMeshTemplet } from "../formats/xmeshplayer.ts";

export type XMeshPlayerId = "uiMajor" | "uiMinor" | "gameMajor" | "gameMinor";
/** lookup order when a templet name is given without its player */
export const XMESH_PLAYER_IDS: XMeshPlayerId[] = ["gameMajor", "gameMinor", "uiMajor", "uiMinor"];

export const XMESH_PLAYER_FILES: Record<XMeshPlayerId, string[]> = {
  uiMajor: ["UIMajorXMeshPlayer.txt", "UIMajorXMeshPlayer_INT.txt"],
  uiMinor: ["UIMinorXMeshPlayer.txt"],
  gameMajor: ["GameMajorXMeshPlayer.txt", "GameMajorXMeshPlayer_INT.txt"],
  gameMinor: ["GameMinorXMeshPlayer.txt"],
};

export interface XMeshPlayers {
  players: Record<XMeshPlayerId, Map<string, XMeshTemplet>>;
  /** per file: compile error (m_strLastError) or missing file */
  errors: { file: string; error: string }[];
}

export function loadXMeshPlayers(read: (name: string) => Uint8Array | undefined): XMeshPlayers {
  const errors: XMeshPlayers["errors"] = [];
  const players = {} as XMeshPlayers["players"];
  for (const id of Object.keys(XMESH_PLAYER_FILES) as XMeshPlayerId[]) {
    const m = new Map<string, XMeshTemplet>();
    for (const f of XMESH_PLAYER_FILES[id]) {
      const b = read(f);
      if (!b) { errors.push({ file: f, error: "not found" }); continue; }
      const r = compileXMeshPlayerScript(b, m);
      if (r.error) errors.push({ file: f, error: r.error });
    }
    players[id] = m;
  }
  return { players, errors };
}

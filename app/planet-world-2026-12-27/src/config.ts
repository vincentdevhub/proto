/** 長度單位皆為公尺，星球中心固定在世界原點。 */
export const PLANET_RADIUS = 600
/** 地形高度的安全上限，用於裁切面與視野剔除的估算。 */
export const MAX_TERRAIN_HEIGHT = 60
export const MAX_OCEAN_DEPTH = 26

export const EYE_HEIGHT = 1.7
export const ORBIT_ALTITUDE = PLANET_RADIUS * 1.6
export const WALK_SPEED = 7
export const GRAVITY = 9.8

/** 玩家在水中會浮起，腳底最多沉到海平面下這個深度。 */
export const WADE_DEPTH = 0.8

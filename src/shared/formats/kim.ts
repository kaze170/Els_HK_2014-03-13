/**
 * Item.kim — the preprocessed item templet table (X2OPTIMIZE_ITEM_TEMPLET_PREPROCESSING).
 *
 * The client loads it with CX2ItemManager::OpenItemScriptFile → LoadAndDoMemory → DoMemoryNotEncrypt
 * and never parses Item.lua / SetItem.lua at runtime when the .kim is present. The file is a raw
 * dump of the KFileSerializer buffer (X2Item_Preprocessing.inl, #pragma pack(1)):
 *
 *   KItemFormatHeader      { magic 'KIM ', version 0x1201, numItems, numSetIDs }      16 B
 *   DWORD                  itemID[numItems]               (ascending; binary-searched)
 *   KItemFormatTemplet     templet[numItems]               188 B each, same order
 *   DWORD                  setID[numSetIDs]               (ascending)
 *   KItemFormatSetItemData set[numSetIDs]                  20 B each
 *   ...blob: strings (WORD length + UTF-16 + NUL), vectors, counted arrays
 *
 * Every "offset" is relative to the start of the file; 0 means absent. Accessors mirror the
 * CX2Item::KItemFormatTemplet getters (X2Item_Preprocessing.cpp), including their defaults.
 */

export const KIM_MAGIC = 0x204d494b; // MAKEFOURCC('K','I','M',' ')
export const KIM_VERSION = 0x1201;
export const KIM_TEMPLET_SIZE = 188;
export const KIM_SETDATA_SIZE = 20;
export const MAX_MODEL_COUNT_A_ITEM = 6;

export enum ItemType { NONE, WEAPON, DEFENCE, ACCESSORY, SKILL, QUICK_SLOT, MATERIAL, SPECIAL, QUEST, OUTLAY, ETC, SKILL_MEMO, PET, RIDING }
export enum ItemGrade { NONE, UNIQUE, ELITE, RARE, NORMAL, LOW }
export enum PeriodType { INFINITY, ENDURANCE, QUANTITY }
export enum ShopPriceType { NONE, CASH, GP }
export enum UseCondition { NONE, ANYONE, ONE_UNIT, ONE_CLASS }
export enum UseType { NONE, SKIN, ATTACH_ANIM, ATTACH_NORMAL }
export enum SlashTraceType { SLASH_TRACE, SLASH_TRACE_TIP, HYPER_SLASH_TRACE, HYPER_SLASH_TRACE_TIP }

export interface ItemStat { baseHP: number; atkPhysic: number; atkMagic: number; defPhysic: number; defMagic: number }
export interface ItemStatRelLV { baseHP: number; atkPhysic: number; atkMagic: number; defPhysic: number; defMagic: number }
export interface SpecialAbility { type: number; coolTime: number; value1: number; value2: number; value3: number; stringValue1: string }
export interface AttachedData { name: string; boneName: string; jiggle?: boolean }
export type Vec3 = [number, number, number];

/** Templet field offsets inside the 188-byte record. */
const T = {
  itemID: 0, flags: 4, flags2: 8, itemLevel: 12, quantity: 16, repairED: 20, repairVP: 24, price: 28, pricePvPPoint: 32,
  setID: 36, addMaxMP: 40, name: 44, description: 48, descriptionInShop: 52, attachFrameName: 56, modelName: 80,
  textureChangeXETName: 104, aniXETName: 108, aniName: 112, shopImage: 116, dropViewer: 120, descriptionInSkillNote: 124,
  stat: 128, buffFactorIndices: 132, specialAbilityList: 136, socketOptions: 140, attachedParticleData: 144,
  attachedMeshData: 148, extra: 152, randomSocketOptions: 156, statRelationLevel: 160,
  endurance: 164, enduranceDamageMin: 166, enduranceDamageMax: 168, summonNpcID: 170,
  buyPvpRankCondition: 172, useLevel: 173, unitType: 174, unitClass: 175, buffID: 176, eqipPosition: 177, coolTime: 178,
  maxSealCount: 179, maxAttribEnchantCount: 180, attributeLevel: 181, numFrameOffsets: 182, numRenderScales: 183,
  numRenderRotates: 184, numCommonItemModelNames: 185, numCommonItemXETNames: 186, numSlashTraces: 187,
} as const;

export class KimFile {
  readonly dv: DataView;
  readonly numItems: number;
  readonly numSets: number;
  readonly templetBase: number;
  readonly setIdBase: number;
  readonly setBase: number;
  private strCache = new Map<number, string>();

  constructor(readonly bytes: Uint8Array) {
    if (bytes.length < 16) throw new Error("kim: truncated header");
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic = this.dv.getUint32(0, true), version = this.dv.getUint32(4, true);
    if (magic !== KIM_MAGIC || version !== KIM_VERSION) throw new Error(`kim: bad magic/version ${magic.toString(16)}/${version.toString(16)}`);
    this.numItems = this.dv.getUint32(8, true);
    this.numSets = this.dv.getUint32(12, true);
    this.templetBase = 16 + 4 * this.numItems;
    this.setIdBase = this.templetBase + KIM_TEMPLET_SIZE * this.numItems;
    this.setBase = this.setIdBase + 4 * this.numSets;
    // DoMemoryNotEncrypt only checks the item part; we need the set tables as well.
    if (bytes.length < this.setBase + KIM_SETDATA_SIZE * this.numSets) throw new Error("kim: truncated tables");
  }

  u32(o: number) { return this.dv.getUint32(o, true); }
  i32(o: number) { return this.dv.getInt32(o, true); }
  f32(o: number) { return this.dv.getFloat32(o, true); }

  /** KItemFormatTemplet::GetWideString: WORD length, then UTF-16; "" for offset 0 or length 0. */
  wideString(off: number): string {
    if (off === 0) return "";
    let s = this.strCache.get(off);
    if (s !== undefined) return s;
    const len = this.dv.getUint16(off, true);
    s = "";
    if (len !== 0) {
      const units = new Uint16Array(len);
      for (let i = 0; i < len; i++) units[i] = this.dv.getUint16(off + 2 + 2 * i, true);
      // the client reads it as a NUL-terminated wchar_t*, so stop at an embedded NUL like it would
      const nul = units.indexOf(0);
      s = String.fromCharCode(...(nul >= 0 ? units.subarray(0, nul) : units));
    }
    this.strCache.set(off, s);
    return s;
  }

  vec3(off: number, defaultOne: boolean): Vec3 {
    if (off === 0) return defaultOne ? [1, 1, 1] : [0, 0, 0];
    return [this.f32(off), this.f32(off + 4), this.f32(off + 8)];
  }

  /** Sorted itemID table (CX2ItemManager::GetItemTemplet does a lower_bound on it). */
  itemIdAt(index: number) { return this.u32(16 + 4 * index); }

  indexOfItem(itemID: number): number {
    let lo = 0, hi = this.numItems;
    const id = itemID >>> 0;
    while (lo < hi) { const m = (lo + hi) >>> 1; if (this.itemIdAt(m) < id) lo = m + 1; else hi = m; }
    return lo < this.numItems && this.itemIdAt(lo) === id ? lo : -1;
  }

  templetAt(index: number): ItemTemplet {
    if (index < 0 || index >= this.numItems) throw new RangeError(`kim: item index ${index}`);
    return new ItemTemplet(this, this.templetBase + KIM_TEMPLET_SIZE * index);
  }

  getItemTemplet(itemID: number): ItemTemplet | undefined {
    const i = this.indexOfItem(itemID);
    return i < 0 ? undefined : this.templetAt(i);
  }

  *templets(): IterableIterator<ItemTemplet> { for (let i = 0; i < this.numItems; i++) yield this.templetAt(i); }

  setIdAt(index: number) { return this.u32(this.setIdBase + 4 * index); }

  getSetItem(setID: number): SetItemData | undefined {
    let lo = 0, hi = this.numSets;
    const id = setID >>> 0;
    while (lo < hi) { const m = (lo + hi) >>> 1; if (this.setIdAt(m) < id) lo = m + 1; else hi = m; }
    return lo < this.numSets && this.setIdAt(lo) === id ? new SetItemData(this, this.setBase + KIM_SETDATA_SIZE * lo) : undefined;
  }

  *sets(): IterableIterator<SetItemData> { for (let i = 0; i < this.numSets; i++) yield new SetItemData(this, this.setBase + KIM_SETDATA_SIZE * i); }

  /** DWORD count followed by `count` records of `size` bytes; [] when the offset is 0. */
  counted<R>(off: number, size: number, read: (o: number) => R): R[] {
    if (off === 0) return [];
    const n = this.u32(off), out: R[] = [];
    for (let i = 0; i < n; i++) out.push(read(off + 4 + size * i));
    return out;
  }
}

export class ItemTemplet {
  constructor(readonly kim: KimFile, readonly off: number) {}
  private u8(f: number) { return this.kim.bytes[this.off + f]!; }
  private u16(f: number) { return this.kim.dv.getUint16(this.off + f, true); }
  private i16(f: number) { return this.kim.dv.getInt16(this.off + f, true); }
  private u32(f: number) { return this.kim.u32(this.off + f); }
  private i32(f: number) { return this.kim.i32(this.off + f); }
  private f32(f: number) { return this.kim.f32(this.off + f); }
  private str(f: number) { return this.kim.wideString(this.u32(f)); }
  private bit(b: number) { return ((this.flags >>> b) & 1) === 1; }
  private field(pos: number) { return (this.flags >>> pos) & 0xf; }

  get itemID() { return this.u32(T.itemID); }
  get flags() { return this.u32(T.flags); }
  get flags2() { return this.u32(T.flags2); }
  get fashion() { return this.bit(0); }
  get vested() { return this.bit(1); }
  get canEnchant() { return this.bit(2); }
  get canUseInventory() { return this.bit(3); }
  get noEquip() { return this.bit(4); }
  get isPcBang() { return this.bit(5); }
  get canHyperMode() { return this.bit(6); }
  get hideSetDesc() { return this.bit(7); }
  get pvpItem() { return (this.flags2 & 1) === 1; }
  get useType(): UseType { return this.field(8); }
  get useCondition(): UseCondition { return this.field(12); }
  get itemType(): ItemType { return this.field(16); }
  get itemGrade(): ItemGrade { return this.field(20); }
  get periodType(): PeriodType { return this.field(24); }
  get shopPriceType(): ShopPriceType { return this.field(28); }

  get itemLevel() { return this.i32(T.itemLevel); }
  get quantity() { return this.i32(T.quantity); }
  get repairED() { return this.f32(T.repairED); }
  get repairVP() { return this.i32(T.repairVP); }
  get price() { return this.i32(T.price); }
  get pricePvPPoint() { return this.i32(T.pricePvPPoint); }
  get setID() { return this.i32(T.setID); }
  get addMaxMP() { return this.f32(T.addMaxMP); }
  get endurance() { return this.i16(T.endurance); }
  get enduranceDamageMin() { return this.i16(T.enduranceDamageMin); }
  get enduranceDamageMax() { return this.i16(T.enduranceDamageMax); }
  get summonNpcID() { return this.u16(T.summonNpcID); }
  get buyPvpRankCondition() { return this.u8(T.buyPvpRankCondition); }
  get useLevel() { return this.u8(T.useLevel); }
  get unitType() { return this.u8(T.unitType); }
  get unitClass() { return this.u8(T.unitClass); }
  get buffID() { return this.u8(T.buffID); }
  get eqipPosition() { return this.u8(T.eqipPosition); }
  get coolTime() { return this.u8(T.coolTime); }
  get maxSealCount() { return this.u8(T.maxSealCount); }
  get maxAttribEnchantCount() { return this.u8(T.maxAttribEnchantCount); }
  get attributeLevel() { return this.u8(T.attributeLevel); }

  get name() { return this.str(T.name); }
  get description() { return this.str(T.description); }
  get descriptionInShop() { return this.str(T.descriptionInShop); }
  get textureChangeXETName() { return this.str(T.textureChangeXETName); }
  get aniXETName() { return this.str(T.aniXETName); }
  get aniName() { return this.str(T.aniName); }
  get shopImage() { return this.str(T.shopImage); }
  get dropViewer() { return this.str(T.dropViewer); }
  get descriptionInSkillNote() { return this.str(T.descriptionInSkillNote); }
  /** GetModelName / GetAttachFrameName: "" for i ≥ MAX_MODEL_COUNT_A_ITEM. */
  modelName(i: number) { return i >= 0 && i < MAX_MODEL_COUNT_A_ITEM ? this.str(T.modelName + 4 * i) : ""; }
  attachFrameName(i: number) { return i >= 0 && i < MAX_MODEL_COUNT_A_ITEM ? this.str(T.attachFrameName + 4 * i) : ""; }
  get modelNames() { return Array.from({ length: MAX_MODEL_COUNT_A_ITEM }, (_, i) => this.modelName(i)); }
  get attachFrameNames() { return Array.from({ length: MAX_MODEL_COUNT_A_ITEM }, (_, i) => this.attachFrameName(i)); }

  /** GetNameColor_ by grade. */
  get nameColor() {
    return ({ [ItemGrade.UNIQUE]: "#CFFCC99", [ItemGrade.ELITE]: "#CFF00FF", [ItemGrade.RARE]: "#CFFFF00", [ItemGrade.NORMAL]: "#CFFFFFF", [ItemGrade.LOW]: "#C888888" } as Record<number, string>)[this.itemGrade] ?? "#CFFFFFF";
  }

  /** GetStatData: all-zero dummy when absent. */
  get stat(): ItemStat {
    const o = this.u32(T.stat), k = this.kim;
    if (o === 0) return { baseHP: 0, atkPhysic: 0, atkMagic: 0, defPhysic: 0, defMagic: 0 };
    return { baseHP: k.f32(o), atkPhysic: k.f32(o + 4), atkMagic: k.f32(o + 8), defPhysic: k.f32(o + 12), defMagic: k.f32(o + 16) };
  }
  get statRelLV(): ItemStatRelLV {
    const o = this.u32(T.statRelationLevel), b = this.kim.bytes;
    if (o === 0) return { baseHP: 0, atkPhysic: 0, atkMagic: 0, defPhysic: 0, defMagic: 0 };
    return { baseHP: b[o]!, atkPhysic: b[o + 1]!, atkMagic: b[o + 2]!, defPhysic: b[o + 3]!, defMagic: b[o + 4]! };
  }
  /** WORD count + WORD buff-factor indices (into CX2BuffTempletManager). */
  get buffFactorIndices(): number[] {
    const o = this.u32(T.buffFactorIndices), dv = this.kim.dv;
    if (o === 0) return [];
    return Array.from({ length: dv.getUint16(o, true) }, (_, i) => dv.getUint16(o + 2 + 2 * i, true));
  }
  get specialAbilities(): SpecialAbility[] {
    const k = this.kim;
    return k.counted(this.u32(T.specialAbilityList), 24, (o) => {
      const s = k.u32(o + 20);
      return { type: k.u32(o), coolTime: k.i32(o + 4), value1: k.i32(o + 8), value2: k.i32(o + 12), value3: k.i32(o + 16), stringValue1: s === 0 ? "Group 0" : k.wideString(s) };
    });
  }
  get socketOptions(): number[] { return this.kim.counted(this.u32(T.socketOptions), 4, (o) => this.kim.i32(o)); }
  get randomSocketOptions(): number[] { return this.kim.counted(this.u32(T.randomSocketOptions), 4, (o) => this.kim.i32(o)); }
  get attachedParticles(): AttachedData[] {
    const k = this.kim;
    return k.counted(this.u32(T.attachedParticleData), 8, (o) => ({ name: k.wideString(k.u32(o)), boneName: k.wideString(k.u32(o + 4)) }));
  }
  /** Mesh name offset carries the jiggle flag in bit 31. */
  get attachedMeshes(): AttachedData[] {
    const k = this.kim;
    return k.counted(this.u32(T.attachedMeshData), 8, (o) => {
      const n = k.u32(o);
      return { name: k.wideString(n & 0x7fffffff), boneName: k.wideString(k.u32(o + 4)), jiggle: (n & 0x80000000) !== 0 };
    });
  }

  /** m_dwOffset_Extra: six consecutive (type, offsetOrValue) lists, sized by the m_byNum* counts. */
  private extra(group: number): [number, number][] {
    const o = this.u32(T.extra);
    const counts = [T.numFrameOffsets, T.numRenderScales, T.numRenderRotates, T.numCommonItemModelNames, T.numCommonItemXETNames, T.numSlashTraces].map((f) => this.u8(f));
    if (o === 0 || counts[group] === 0) return [];
    let start = 0;
    for (let g = 0; g < group; g++) start += counts[g]!;
    return Array.from({ length: counts[group]! }, (_, i) => [this.kim.u32(o + 8 * (start + i)), this.kim.u32(o + 8 * (start + i) + 4)] as [number, number]);
  }
  private byUnit<R>(group: number, unitType: number, map: (v: number) => R, fallback: R): R {
    for (const [t, v] of this.extra(group)) if (t === unitType) return map(v);
    return fallback;
  }
  frameOffset(unitType: number): Vec3 { return this.byUnit(0, unitType, (v) => this.kim.vec3(v, false), [0, 0, 0] as Vec3); }
  renderScale(unitType: number): Vec3 { return this.byUnit(1, unitType, (v) => this.kim.vec3(v, true), [1, 1, 1] as Vec3); }
  renderRotate(unitType: number): Vec3 { return this.byUnit(2, unitType, (v) => this.kim.vec3(v, false), [0, 0, 0] as Vec3); }
  commonItemModelName(unitType: number) { return this.byUnit(3, unitType, (v) => this.kim.wideString(v), ""); }
  commonItemXETName(unitType: number) { return this.byUnit(4, unitType, (v) => this.kim.wideString(v), ""); }

  /** GetSlashTraceColors (D3DCOLOR ARGB). Unit-specific defaults: UT_ELESIS / UT_ARA. */
  slashTraceColors(unitType = 0, units?: { ELESIS?: number; ARA?: number }) {
    let normal = 0xcc5555ff, tip = 0xcc5555ff, hyper = 0xccff3333, hyperTip = 0xffff3333;
    if (units?.ARA !== undefined && unitType === units.ARA) normal = tip = 0xffcc9933;
    else if (units?.ELESIS !== undefined && unitType === units.ELESIS) normal = tip = 0xfffa7819;
    for (const [t, v] of this.extra(5)) {
      if (t === SlashTraceType.SLASH_TRACE) normal = v;
      else if (t === SlashTraceType.SLASH_TRACE_TIP) tip = v;
      else if (t === SlashTraceType.HYPER_SLASH_TRACE) hyper = v;
      else if (t === SlashTraceType.HYPER_SLASH_TRACE_TIP) hyperTip = v;
    }
    return { normal, tip, hyper, hyperTip };
  }
}

export class SetItemData {
  constructor(readonly kim: KimFile, readonly off: number) {}
  get setID() { return this.kim.u32(this.off); }
  get maxLevel() { return this.kim.i32(this.off + 4); }
  get setName() { return this.kim.wideString(this.kim.u32(this.off + 8)); }
  get itemIDs(): number[] { return this.kim.counted(this.kim.u32(this.off + 12), 4, (o) => this.kim.u32(o)); }
  /** (needPartsNum, option) pairs, ascending by needPartsNum. */
  get needPartsNumNOptions(): { needPartsNum: number; option: number }[] {
    return this.kim.counted(this.kim.u32(this.off + 16), 8, (o) => ({ needPartsNum: this.kim.u32(o), option: this.kim.i32(o + 4) }));
  }
  /**
   * GetSetItemOptions: options of the highest tier whose needPartsNum ≤ equipped count — only that
   * tier (all entries sharing its needPartsNum), not the cumulative lower tiers.
   */
  setItemOptions(numEquipped: number): number[] {
    const list = this.needPartsNumNOptions, n = numEquipped >>> 0;
    let end = 0;
    while (end < list.length && !(n < list[end]!.needPartsNum)) end++; // upper_bound
    if (end === 0) return [];
    const tier = list[end - 1]!.needPartsNum;
    let start = 0;
    while (start < end && list[start]!.needPartsNum < tier) start++; // lower_bound
    return list.slice(start, end).map((e) => e.option);
  }
}

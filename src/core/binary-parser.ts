export interface Segment {
  loadAddr: number;
  data: Uint8Array;
}

export interface ESP32Image {
  magic: number;
  segmentCount: number;
  entryAddr: number;
  segments: Segment[];
}

export class BinaryParser {
  static parse(buffer: ArrayBuffer, fileName: string = 'unknown', onLog: (m: string) => void = () => {}): ESP32Image {
    const view = new DataView(buffer);
    if (buffer.byteLength < 1) throw new Error("Empty buffer");
    
    const magic = view.getUint8(0);
    
    // If not a structured ESP32 image (0xE9), treat as raw data with heuristic placement
    if (magic !== 0xE9) {
      onLog(`[PARSER] Raw data detected for ${fileName}. Guessing placement...`);
      let loadAddr = 0;
      if (fileName.includes('partition')) loadAddr = 0x8000;
      else if (fileName.includes('boot')) loadAddr = 0x1000;
      else if (fileName.includes('firmware')) loadAddr = 0x10000;
      
      onLog(`[PARSER] Mapping raw ${fileName} to 0x${loadAddr.toString(16)}`);
      return {
        magic: 0,
        segmentCount: 1,
        entryAddr: loadAddr, // For raw files, entry is just start
        segments: [{ loadAddr, data: new Uint8Array(buffer) }]
      };
    }

    const segmentCount = view.getUint8(1);
    const entryAddr = view.getUint32(4, true);
    
    onLog(`[PARSER] Parsing structured image: ${fileName}, magic=0x${magic.toString(16)}, segments=${segmentCount}, entry=0x${entryAddr.toString(16)}`);

    const segments: Segment[] = [];
    let offset = 24; // Header size for ESP32 image

    for (let i = 0; i < segmentCount; i++) {
      if (offset + 8 > buffer.byteLength) {
        onLog(`[PARSER] TRUNCATED: Offset ${offset} exceeds buffer`);
        break;
      }
      
      const loadAddr = view.getUint32(offset, true);
      const dataLen = view.getUint32(offset + 4, true);
      offset += 8;

      onLog(`[PARSER] Segment ${i}: addr=0x${loadAddr.toString(16)}, len=${dataLen} bytes`);

      if (offset + dataLen > buffer.byteLength) {
        onLog(`[PARSER] ERROR: Segment ${i} exceeds buffer. Skipping.`);
        continue;
      }

      const segmentData = new Uint8Array(buffer, offset, dataLen);
      segments.push({ loadAddr, data: segmentData });
      offset += dataLen;
    }

    return {
      magic,
      segmentCount,
      entryAddr,
      segments
    };
  }
}

-- Wireshark dissector for the Lightstick Show Protocol (LSP) v1 UDP cue packet.
--
-- Use it once:      wireshark -X lua_script:wireshark/lightstick.lua
--                   tshark    -X lua_script:wireshark/lightstick.lua -r capture.pcapng -Y lightstick
-- Or install it:    copy this file into Wireshark's personal Lua plugins folder
--                   (Wireshark > About > Folders > Personal Lua Plugins) and restart Wireshark.
--
-- Packet layout (28 bytes, big-endian / network byte order), same as src/protocol.js:
--   0 magic "LS" | 2 version | 3 flags | 4 seq u32 | 8 sentAt f64 | 16 RGB | 19 pattern
--   20 param u16 | 22 intensity | 23 song | 24 fadeMs u16 | 26 beat u16

local lsp = Proto("lightstick", "Lightstick Show Protocol (cue)")

local PATTERNS = {
  [0] = "ALL", [1] = "WAVE", [2] = "RIPPLE", [3] = "TIER_CHASE", [4] = "CORNER_CHASE",
  [5] = "SPLIT", [6] = "CHECKER", [7] = "SECTION_BLOCKS", [8] = "HEARTBEAT",
}

local f = lsp.fields
f.magic     = ProtoField.string("lightstick.magic", "Magic")
f.version   = ProtoField.uint8("lightstick.version", "Version")
f.flags     = ProtoField.uint8("lightstick.flags", "Flags", base.HEX)
f.pulse     = ProtoField.bool("lightstick.flags.pulse", "PULSE (flash on the beat)", 8, nil, 0x01)
f.blackout  = ProtoField.bool("lightstick.flags.blackout", "BLACKOUT", 8, nil, 0x02)
f.reduced   = ProtoField.bool("lightstick.flags.reduced", "REDUCED (reduce flashing on)", 8, nil, 0x04)
f.manual    = ProtoField.bool("lightstick.flags.manual", "MANUAL (live pad)", 8, nil, 0x08)
f.seq       = ProtoField.uint32("lightstick.seq", "Sequence number")
f.sent_at   = ProtoField.double("lightstick.sent_at", "Sent at (ms since Unix epoch)")
f.color     = ProtoField.uint24("lightstick.color", "Colour (RGB)", base.HEX)
f.pattern   = ProtoField.uint8("lightstick.pattern", "Pattern", base.DEC, PATTERNS)
f.param     = ProtoField.uint16("lightstick.param", "Pattern parameter")
f.intensity = ProtoField.uint8("lightstick.intensity", "Intensity (0-255)")
f.song      = ProtoField.uint8("lightstick.song", "Song index (255 = none)")
f.fade      = ProtoField.uint16("lightstick.fade_ms", "Fade / decay (ms)")
f.beat      = ProtoField.uint16("lightstick.beat", "Beat counter")

local function is_lsp(buf)
  return buf:len() == 28 and buf(0, 2):string() == "LS"
end

function lsp.dissector(buf, pinfo, tree)
  if not is_lsp(buf) then return 0 end
  pinfo.cols.protocol = "LIGHTSTICK"
  local t = tree:add(lsp, buf(), "Lightstick cue, 28 bytes")
  t:add(f.magic, buf(0, 2))
  t:add(f.version, buf(2, 1))
  local fl = t:add(f.flags, buf(3, 1))
  fl:add(f.pulse, buf(3, 1))
  fl:add(f.blackout, buf(3, 1))
  fl:add(f.reduced, buf(3, 1))
  fl:add(f.manual, buf(3, 1))
  t:add(f.seq, buf(4, 4))
  t:add(f.sent_at, buf(8, 8))
  t:add(f.color, buf(16, 3))
  t:add(f.pattern, buf(19, 1))
  t:add(f.param, buf(20, 2))
  t:add(f.intensity, buf(22, 1))
  t:add(f.song, buf(23, 1))
  t:add(f.fade, buf(24, 2))
  t:add(f.beat, buf(26, 2))
  local flags = buf(3, 1):uint()
  pinfo.cols.info = string.format("Cue #%d  colour #%06x  %s%s%s  beat %d",
    buf(4, 4):uint(), buf(16, 3):uint(), PATTERNS[buf(19, 1):uint()] or "?",
    (bit.band(flags, 0x01) ~= 0) and "  PULSE" or "",
    (bit.band(flags, 0x02) ~= 0) and "  BLACKOUT" or "",
    buf(26, 2):uint())
  return 28
end

-- Gateways listen on UDP 41000 + sectionId (stadium: up to 90 sections, classic: up to 400 sticks).
local udp_table = DissectorTable.get("udp.port")
for port = 41000, 41399 do udp_table:add(port, lsp) end

-- Also recognise the packet on any other UDP port by its "LS" magic.
lsp:register_heuristic("udp", function(buf, pinfo, tree)
  if not is_lsp(buf) then return false end
  lsp.dissector(buf, pinfo, tree)
  return true
end)

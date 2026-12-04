package voice

import (
	"encoding/binary"
	"errors"
)

// ErrNotWAV is a recording that is not a PCM WAV file.
var ErrNotWAV = errors.New("not a WAV file")

// WAVInfo is what a WAV header says.
type WAVInfo struct {
	Channels   int
	SampleRate int
	Bits       int
	Seconds    float64
}

// WAVDuration reads a RIFF/WAVE header and gives the recording's length. A data chunk whose size
// is unknown (0 or 0xFFFFFFFF, as streaming recorders write) or runs past the end counts what is there.
func WAVDuration(b []byte) (WAVInfo, error) {
	if len(b) < 12 || string(b[0:4]) != "RIFF" || string(b[8:12]) != "WAVE" {
		return WAVInfo{}, ErrNotWAV
	}
	var info WAVInfo
	byteRate := 0
	for off := 12; off+8 <= len(b); {
		id := string(b[off : off+4])
		size := int64(binary.LittleEndian.Uint32(b[off+4 : off+8]))
		body := off + 8
		switch id {
		case "fmt ":
			if size < 16 || int64(body)+16 > int64(len(b)) {
				return WAVInfo{}, ErrNotWAV
			}
			info.Channels = int(binary.LittleEndian.Uint16(b[body+2:]))
			info.SampleRate = int(binary.LittleEndian.Uint32(b[body+4:]))
			byteRate = int(binary.LittleEndian.Uint32(b[body+8:]))
			info.Bits = int(binary.LittleEndian.Uint16(b[body+14:]))
			if byteRate == 0 {
				byteRate = info.SampleRate * info.Channels * info.Bits / 8
			}
		case "data":
			if byteRate <= 0 {
				return WAVInfo{}, ErrNotWAV
			}
			left := int64(len(b) - body)
			if size == 0 || size == 0xFFFFFFFF || size > left {
				size = left
			}
			info.Seconds = float64(size) / float64(byteRate)
			return info, nil
		}
		next := int64(body) + size + size%2 // chunks are padded to an even size
		if next > int64(len(b)) {
			break
		}
		off = int(next)
	}
	return WAVInfo{}, ErrNotWAV
}

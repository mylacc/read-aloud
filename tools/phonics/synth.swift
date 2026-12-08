import AVFoundation
import Foundation

// usage: synth <voiceIdentifier|-> <outdir> ; reads "id<TAB>ssml" lines from stdin
let args = CommandLine.arguments
let voiceId = args[1]
let outDir = args[2]
let synth = AVSpeechSynthesizer()
if voiceId == "list" {
  for v in AVSpeechSynthesisVoice.speechVoices() where v.language.hasPrefix("en") {
    print(v.identifier, v.name, v.language, v.quality.rawValue)
  }
  exit(0)
}
var jobs: [(String, String)] = []
while let line = readLine() {
  let parts = line.split(separator: "\t", maxSplits: 1).map(String.init)
  if parts.count == 2 { jobs.append((parts[0], parts[1])) }
}
var index = 0
func next() {
  if index >= jobs.count { exit(0) }
  let (id, ssml) = jobs[index]
  index += 1
  guard let u = AVSpeechUtterance(ssmlRepresentation: ssml) else { print("bad ssml", id); next(); return }
  if voiceId != "-", let v = AVSpeechSynthesisVoice(identifier: voiceId) { u.voice = v }
  var file: AVAudioFile? = nil
  synth.write(u) { buffer in
    guard let pcm = buffer as? AVAudioPCMBuffer else { return }
    if pcm.frameLength == 0 {
      file = nil
      print("done", id)
      DispatchQueue.main.async { next() }
      return
    }
    if file == nil {
      let url = URL(fileURLWithPath: outDir).appendingPathComponent(id + ".caf")
      file = try? AVAudioFile(forWriting: url, settings: pcm.format.settings, commonFormat: pcm.format.commonFormat, interleaved: pcm.format.isInterleaved)
    }
    try? file?.write(from: pcm)
  }
}
DispatchQueue.main.async { next() }
RunLoop.main.run()

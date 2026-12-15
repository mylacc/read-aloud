import Foundation
import Vision
import ImageIO
import CoreGraphics
import Darwin
#if canImport(FoundationModels)
import FoundationModels
#endif

struct WordOut: Encodable {
    let text: String
    let confidence: Double
    let x0: Double
    let y0: Double
    let x1: Double
    let y1: Double
}

struct LineOut: Encodable {
    let text: String
    let confidence: Double
    let x0: Double
    let y0: Double
    let x1: Double
    let y1: Double
    let words: [WordOut]
}

struct OcrResponse: Encodable {
    let width: Int
    let height: Int
    let lines: [LineOut]
}

struct ChooseItem: Decodable {
    let sentence: String
    let a: String
    let b: String
}

struct ChooseRequest: Decodable {
    let items: [ChooseItem]
}

struct ChooseResponse: Encodable {
    let available: Bool
    let choices: [String]
}

func loadCustomWords() -> [String] {
    let dir = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL.deletingLastPathComponent()
    var words: [String] = []
    var seen = Set<String>()
    for name in ["custom-words.txt", "custom-words.local.txt"] {
        let p = dir.appendingPathComponent(name)
        guard let text = try? String(contentsOf: p, encoding: .utf8) else { continue }
        for line in text.components(separatedBy: .newlines) {
            let w = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if w.isEmpty || w.hasPrefix("#") { continue }
            if seen.insert(w).inserted { words.append(w) }
        }
    }
    return words
}

let defaultCustomWords = loadCustomWords()

func makeTextRequest(extraWords: [String] = []) -> VNRecognizeTextRequest {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.recognitionLanguages = ["en-US"]
    request.minimumTextHeight = 0.01
    if !defaultCustomWords.isEmpty || !extraWords.isEmpty {
        request.customWords = extraWords.isEmpty ? defaultCustomWords : defaultCustomWords + extraWords
    }
    return request
}

var sharedRequest = makeTextRequest()

func recognizeImage(data: Data) throws -> OcrResponse {
    guard let src = CGImageSourceCreateWithData(data as CFData, nil),
          let rawImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        throw NSError(domain: "VisionOCR", code: 1, userInfo: [NSLocalizedDescriptionKey: "Could not decode image"])
    }
    let origW = rawImage.width
    let origH = rawImage.height

    // Normalize input into a single fixed 768x768 RGB canvas (placed at top-left, scaled down
    // only if larger than 768px) so Apple Vision / E5RT compiles one execution plan.
    let canvasSize = 768
    let fitScale = min(1.0, Double(canvasSize) / Double(max(origW, origH)))
    let drawW = max(1, Int(round(Double(origW) * fitScale)))
    let drawH = max(1, Int(round(Double(origH) * fitScale)))
    let cs = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.noneSkipLast.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: canvasSize,
        height: canvasSize,
        bitsPerComponent: 8,
        bytesPerRow: canvasSize * 4,
        space: cs,
        bitmapInfo: bitmapInfo
    ) else {
        throw NSError(domain: "VisionOCR", code: 2, userInfo: [NSLocalizedDescriptionKey: "Could not allocate canvas"])
    }
    ctx.setFillColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
    ctx.fill(CGRect(x: 0, y: 0, width: canvasSize, height: canvasSize))
    ctx.interpolationQuality = .high
    ctx.draw(rawImage, in: CGRect(x: 0, y: canvasSize - drawH, width: drawW, height: drawH))
    guard let cgImage = ctx.makeImage() else {
        throw NSError(domain: "VisionOCR", code: 3, userInfo: [NSLocalizedDescriptionKey: "Could not render canvas"])
    }

    let invScale = Double(canvasSize) / fitScale
    let request = sharedRequest
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    try handler.perform([request])

    var lines: [LineOut] = []
    for obs in request.results ?? [] {
        guard let cand = obs.topCandidates(1).first else { continue }
        let fullText = cand.string
        let conf = Double(cand.confidence) * 100.0
        let lb = obs.boundingBox
        let lx0 = lb.minX * invScale
        let lx1 = lb.maxX * invScale
        let ly0 = (1.0 - lb.maxY) * invScale
        let ly1 = (1.0 - lb.minY) * invScale

        var words: [WordOut] = []
        var idx = fullText.startIndex
        while idx < fullText.endIndex {
            while idx < fullText.endIndex && fullText[idx].isWhitespace {
                idx = fullText.index(after: idx)
            }
            if idx >= fullText.endIndex { break }
            var end = idx
            while end < fullText.endIndex && !fullText[end].isWhitespace {
                end = fullText.index(after: end)
            }
            let token = String(fullText[idx..<end])
            let range = idx..<end
            let wb: CGRect
            if let rectObs = try? cand.boundingBox(for: range) {
                wb = rectObs.boundingBox
            } else {
                wb = lb
            }
            words.append(WordOut(
                text: token,
                confidence: conf,
                x0: wb.minX * invScale,
                y0: (1.0 - wb.maxY) * invScale,
                x1: wb.maxX * invScale,
                y1: (1.0 - wb.minY) * invScale
            ))
            idx = end
        }
        if !words.isEmpty {
            lines.append(LineOut(text: fullText, confidence: conf, x0: lx0, y0: ly0, x1: lx1, y1: ly1, words: words))
        }
    }
    lines.sort { $0.y0 < $1.y0 }
    return OcrResponse(width: origW, height: origH, lines: lines)
}

// ---------- On-device Apple FoundationModels constrained A/B disambiguator ----------

let llmSemaphore = DispatchSemaphore(value: 1)

func llmAvailable() -> Bool {
    #if canImport(FoundationModels)
    if #available(macOS 26.0, *) {
        if case .available = SystemLanguageModel.default.availability {
            return true
        }
    }
    #endif
    return false
}

func runChooseSync(items: [ChooseItem]) -> ChooseResponse {
    #if canImport(FoundationModels)
    if #available(macOS 26.0, *), case .available = SystemLanguageModel.default.availability {
        llmSemaphore.wait()
        defer { llmSemaphore.signal() }
        var results = [String](repeating: "A", count: items.count)
        let done = DispatchSemaphore(value: 0)
        Task {
            let opts = GenerationOptions(temperature: 0.0, maximumResponseTokens: 4)
            for (idx, item) in items.enumerated() {
                let session = LanguageModelSession(
                    instructions: "You resolve OCR disagreements in comic book dialogue. Reply with ONLY the single letter A or B."
                )
                let prompt = "Fill the blank with the best OCR reading:\n\(item.sentence)\nA) \(item.a)\nB) \(item.b)\nAnswer (A or B):"
                if let resp = try? await session.respond(to: prompt, options: opts) {
                    let ans = resp.content.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
                    if ans.hasPrefix("B") {
                        results[idx] = "B"
                    } else {
                        results[idx] = "A"
                    }
                }
            }
            done.signal()
        }
        done.wait()
        return ChooseResponse(available: true, choices: results)
    }
    #endif
    return ChooseResponse(available: false, choices: items.map { _ in "A" })
}

// ---------- Length-prefixed stdio worker (auto-recycled by --serve every 180 jobs) ----------

func readExact(fd: Int32, count: Int) -> Data? {
    var out = Data(count: count)
    var got = 0
    while got < count {
        let n = out.withUnsafeMutableBytes { ptr -> Int in
            guard let base = ptr.baseAddress else { return -1 }
            return Darwin.read(fd, base.advanced(by: got), count - got)
        }
        if n <= 0 { return nil }
        got += n
    }
    return out
}

func writeExact(fd: Int32, data: Data) -> Bool {
    var sent = 0
    return data.withUnsafeBytes { ptr in
        guard let base = ptr.baseAddress else { return false }
        while sent < data.count {
            let n = Darwin.write(fd, base.advanced(by: sent), data.count - sent)
            if n <= 0 { return false }
            sent += n
        }
        return true
    }
}

func writeFrame(fd: Int32, status: UInt8, payload: Data) -> Bool {
    var header = Data(capacity: 5)
    header.append(status)
    var len = UInt32(payload.count).bigEndian
    withUnsafeBytes(of: &len) { header.append(contentsOf: $0) }
    return writeExact(fd: fd, data: header) && (payload.isEmpty || writeExact(fd: fd, data: payload))
}

func warmupVision() {
    let cs = CGColorSpaceCreateDeviceRGB()
    let sz = 768
    if let ctx = CGContext(data: nil, width: sz, height: sz, bitsPerComponent: 8, bytesPerRow: sz * 4, space: cs, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) {
        ctx.setFillColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
        ctx.fill(CGRect(x: 0, y: 0, width: sz, height: sz))
        if let img = ctx.makeImage() {
            _ = try? VNImageRequestHandler(cgImage: img, options: [:]).perform([sharedRequest])
        }
    }
}

func runWorker() {
    signal(SIGPIPE, SIG_IGN)
    warmupVision()
    _ = writeFrame(fd: STDOUT_FILENO, status: 2, payload: Data())
    let enc = JSONEncoder()
    while true {
        guard let lenData = readExact(fd: STDIN_FILENO, count: 4) else { break }
        let len = lenData.withUnsafeBytes { $0.load(as: UInt32.self).bigEndian }
        if len == 0 || len > 25_000_000 { break }
        guard let body = readExact(fd: STDIN_FILENO, count: Int(len)) else { break }
        var fatal = false
        autoreleasepool {
            do {
                let res = try recognizeImage(data: body)
                let json = try enc.encode(res)
                if !writeFrame(fd: STDOUT_FILENO, status: 0, payload: json) { fatal = true }
            } catch {
                let msg = error.localizedDescription
                let err = Data("{\"error\":\(String(reflecting: msg))}\n".utf8)
                _ = writeFrame(fd: STDOUT_FILENO, status: 1, payload: err)
                if msg.contains("CRImageReaderError") || msg.contains("e5rt") { fatal = true }
            }
        }
        if fatal { break }
    }
    exit(0)
}

// ---------- Supervisor managing an auto-recycling child worker ----------

final class WorkerSupervisor {
    private let exePath: String
    private var proc: Process?
    private var inPipe: Pipe?
    private var outPipe: Pipe?
    private var handled = 0
    private let maxJobsPerWorker = 150
    private let sem = DispatchSemaphore(value: 1)

    init(exePath: String) {
        self.exePath = exePath
    }

    private func stopLocked() {
        inPipe?.fileHandleForWriting.closeFile()
        outPipe?.fileHandleForReading.closeFile()
        if let p = proc, p.isRunning { p.terminate() }
        proc = nil
        inPipe = nil
        outPipe = nil
        handled = 0
    }

    private func ensureStartedLocked() -> Bool {
        if let p = proc, p.isRunning, handled < maxJobsPerWorker {
            return true
        }
        stopLocked()
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exePath)
        p.arguments = ["--worker"]
        let inp = Pipe()
        let outp = Pipe()
        p.standardInput = inp
        p.standardOutput = outp
        do {
            try p.run()
        } catch {
            fputs("Failed to spawn worker: \(error.localizedDescription)\n", stderr)
            return false
        }
        guard let hdr = readExact(fd: outp.fileHandleForReading.fileDescriptor, count: 5), hdr[0] == 2 else {
            p.terminate()
            return false
        }
        self.proc = p
        self.inPipe = inp
        self.outPipe = outp
        self.handled = 0
        return true
    }

    func warmup() {
        sem.wait()
        defer { sem.signal() }
        _ = ensureStartedLocked()
    }

    func ocr(data: Data) -> (ok: Bool, body: Data) {
        sem.wait()
        defer { sem.signal() }
        for attempt in 0..<2 {
            guard ensureStartedLocked(), let inp = inPipe, let outp = outPipe else {
                continue
            }
            var len = UInt32(data.count).bigEndian
            var req = Data(capacity: 4 + data.count)
            withUnsafeBytes(of: &len) { req.append(contentsOf: $0) }
            req.append(data)
            let wfd = inp.fileHandleForWriting.fileDescriptor
            let rfd = outp.fileHandleForReading.fileDescriptor
            if !writeExact(fd: wfd, data: req) {
                stopLocked()
                continue
            }
            guard let hdr = readExact(fd: rfd, count: 5) else {
                stopLocked()
                continue
            }
            let status = hdr[0]
            let rlen = hdr.subdata(in: 1..<5).withUnsafeBytes { $0.load(as: UInt32.self).bigEndian }
            guard let payload = (rlen == 0 ? Data() : readExact(fd: rfd, count: Int(rlen))) else {
                stopLocked()
                continue
            }
            handled += 1
            if status == 0 {
                return (true, payload)
            }
            let errStr = String(data: payload, encoding: .utf8) ?? ""
            if attempt == 0 && (errStr.contains("CRImageReaderError") || errStr.contains("e5rt")) {
                fputs("Recycling Apple Vision worker after E5RT error...\n", stderr)
                stopLocked()
                continue
            }
            return (false, payload)
        }
        return (false, Data("{\"error\":\"Apple Vision worker unavailable\"}\n".utf8))
    }
}

// ---------- Minimal HTTP/1.1 server (POSIX sockets, zero deps) ----------

func sendResponse(fd: Int32, status: String, contentType: String, body: Data) {
    let header = "HTTP/1.1 \(status)\r\n" +
        "Content-Type: \(contentType)\r\n" +
        "Content-Length: \(body.count)\r\n" +
        "Access-Control-Allow-Origin: *\r\n" +
        "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n" +
        "Access-Control-Allow-Headers: Content-Type\r\n" +
        "Access-Control-Allow-Private-Network: true\r\n" +
        "Connection: close\r\n\r\n"
    var out = Data(header.utf8)
    out.append(body)
    _ = writeExact(fd: fd, data: out)
}

func handleClient(fd: Int32, supervisor: WorkerSupervisor) {
    defer { Darwin.close(fd) }
    var tv = timeval(tv_sec: 30, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

    var raw = Data()
    var buf = [UInt8](repeating: 0, count: 65536)
    var headerEnd: Int? = nil
    var contentLength = 0
    var sentContinue = false
    let sep = Data("\r\n\r\n".utf8)

    while true {
        let n = Darwin.read(fd, &buf, buf.count)
        if n <= 0 { break }
        raw.append(buf, count: n)
        if headerEnd == nil, let r = raw.range(of: sep) {
            headerEnd = r.upperBound
            if let headStr = String(data: raw.subdata(in: 0..<r.lowerBound), encoding: .utf8) {
                for line in headStr.components(separatedBy: "\r\n") {
                    let low = line.lowercased()
                    if low.hasPrefix("content-length:") {
                        contentLength = Int(line.split(separator: ":", maxSplits: 1)[1].trimmingCharacters(in: .whitespaces)) ?? 0
                    } else if low.hasPrefix("expect:") && low.contains("100-continue") && !sentContinue {
                        sentContinue = true
                        _ = writeExact(fd: fd, data: Data("HTTP/1.1 100 Continue\r\n\r\n".utf8))
                    }
                }
            }
        }
        if let he = headerEnd, raw.count >= he + contentLength { break }
        if raw.count > 25_000_000 { break }
    }
    guard let he = headerEnd,
          let headStr = String(data: raw.subdata(in: 0..<(he - 4)), encoding: .utf8),
          let reqLine = headStr.components(separatedBy: "\r\n").first else {
        return
    }
    let parts = reqLine.split(separator: " ")
    guard parts.count >= 2 else { return }
    let method = String(parts[0])
    let path = String(parts[1]).split(separator: "?").first.map(String.init) ?? "/"

    if method == "OPTIONS" {
        sendResponse(fd: fd, status: "204 No Content", contentType: "text/plain", body: Data())
        return
    }
    if method == "GET" && path == "/healthz" {
        let json = Data("{\"ok\":true,\"engine\":\"apple-vision\",\"customWords\":\(defaultCustomWords.count),\"llm\":\(llmAvailable() ? "true" : "false")}\n".utf8)
        sendResponse(fd: fd, status: "200 OK", contentType: "application/json", body: json)
        return
    }
    if method == "POST" && path == "/ocr" {
        let body = raw.subdata(in: he..<min(raw.count, he + contentLength))
        let res = supervisor.ocr(data: body)
        sendResponse(fd: fd, status: res.ok ? "200 OK" : "400 Bad Request", contentType: "application/json", body: res.body)
        return
    }
    if method == "POST" && path == "/choose" {
        let body = raw.subdata(in: he..<min(raw.count, he + contentLength))
        do {
            let req = try JSONDecoder().decode(ChooseRequest.self, from: body)
            let res = runChooseSync(items: req.items)
            let json = try JSONEncoder().encode(res)
            sendResponse(fd: fd, status: "200 OK", contentType: "application/json", body: json)
        } catch {
            let err = Data("{\"error\":\(String(reflecting: error.localizedDescription))}\n".utf8)
            sendResponse(fd: fd, status: "400 Bad Request", contentType: "application/json", body: err)
        }
        return
    }
    sendResponse(fd: fd, status: "404 Not Found", contentType: "text/plain", body: Data("not found\n".utf8))
}

func runServer(host: String, port: UInt16) {
    signal(SIGPIPE, SIG_IGN)
    let exePath = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL.path
    let supervisor = WorkerSupervisor(exePath: exePath)
    fputs("Warming up Apple Vision worker (\(defaultCustomWords.count) custom words, llm=\(llmAvailable()))...\n", stderr)
    supervisor.warmup()

    let sock = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    guard sock >= 0 else {
        fputs("socket() failed\n", stderr)
        exit(1)
    }
    var yes: Int32 = 1
    setsockopt(sock, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = port.bigEndian
    addr.sin_addr.s_addr = (host == "0.0.0.0") ? INADDR_ANY.bigEndian : inet_addr(host)

    let bindRes = withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            Darwin.bind(sock, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
        }
    }
    guard bindRes == 0 else {
        perror("bind")
        exit(1)
    }
    guard Darwin.listen(sock, 64) == 0 else {
        perror("listen")
        exit(1)
    }
    fputs("Apple Vision OCR helper listening on http://\(host):\(port) (POST /ocr, POST /choose, GET /healthz)\n", stderr)

    let queue = DispatchQueue(label: "vision-ocr", attributes: .concurrent)
    while true {
        var clientAddr = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let client = withUnsafeMutablePointer(to: &clientAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.accept(sock, $0, &len)
            }
        }
        if client < 0 { continue }
        queue.async { handleClient(fd: client, supervisor: supervisor) }
    }
}

// ---------- CLI entrypoint ----------

let args = Array(CommandLine.arguments.dropFirst())
if args.first == "--worker" {
    runWorker()
} else if args.first == "--serve" {
    let bindArg = args.count > 1 ? args[1] : "127.0.0.1:8098"
    let hp = bindArg.split(separator: ":")
    let host = hp.count == 2 ? String(hp[0]) : "127.0.0.1"
    let port = UInt16(hp.last ?? "8098") ?? 8098
    runServer(host: host, port: port)
} else if !args.isEmpty {
    let enc = JSONEncoder()
    enc.outputFormatting = [.prettyPrinted]
    for path in args {
        do {
            let data = try Data(contentsOf: URL(fileURLWithPath: path))
            let res = try recognizeImage(data: data)
            let json = try enc.encode(res)
            if let s = String(data: json, encoding: .utf8) { print(s) }
        } catch {
            fputs("Error on \(path): \(error.localizedDescription)\n", stderr)
            exit(1)
        }
    }
} else {
    fputs("Usage:\n  vision-ocr <image.png> [...]\n  vision-ocr --serve [127.0.0.1:8098]\n", stderr)
    exit(1)
}

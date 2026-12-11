#!/usr/bin/env swift
// 本地一次性 OCR：只读取传入图片并把识别文本输出到 stdout，不保存图片内容。

import AppKit
import Foundation
import Vision

// 读取命令行图片路径。
let arguments = CommandLine.arguments
guard arguments.count == 2 else {
  fputs("Usage: ocr-image.swift <image-path>\n", stderr)
  exit(2)
}

let imageURL = URL(fileURLWithPath: arguments[1])
guard let image = NSImage(contentsOf: imageURL), let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
  fputs("无法读取图片。\n", stderr)
  exit(1)
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.recognitionLanguages = ["zh-Hans", "en-US"]

let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
do {
  try handler.perform([request])
  let text = (request.results ?? [])
    .compactMap { $0.topCandidates(1).first?.string }
    .joined(separator: "\n")
  print(text)
} catch {
  fputs("OCR 失败：\(error.localizedDescription)\n", stderr)
  exit(1)
}

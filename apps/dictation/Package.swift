// swift-tools-version: 6.2
// Relay Dictation: the macOS helper behind the desktop app's fn-key dictation (README.md).
import PackageDescription

let package = Package(
  name: "RelayDictation",
  platforms: [.macOS(.v15)],
  dependencies: [
    // The phone's recognizer (apps/mobile/modules/voz-dictation): same model, same major version.
    .package(url: "https://github.com/Desert-Ant-Labs/desert-ant-core.git", "3.1.0"..<"4.0.0"),
  ],
  targets: [
    .executableTarget(
      name: "RelayDictation",
      dependencies: [.product(name: "Voz", package: "desert-ant-core")],
      swiftSettings: [.swiftLanguageMode(.v5)]
    ),
  ]
)

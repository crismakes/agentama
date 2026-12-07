// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "Agentama",
    platforms: [.macOS(.v13)],
    targets: [
        .executableTarget(name: "Agentama", path: "Sources/Agentama")
    ]
)

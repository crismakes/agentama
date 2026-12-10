// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "Agentama",
    platforms: [.macOS(.v14)],
    dependencies: [
        // MetalUI 0.5.1 (alpha), fetched and patched by fetch-metalui.sh: see that script.
        .package(path: ".metalui"),
    ],
    targets: [
        .executableTarget(
            name: "Agentama",
            dependencies: [.product(name: "MetalUI", package: ".metalui")],
            path: "Sources/Agentama"
        )
    ]
)

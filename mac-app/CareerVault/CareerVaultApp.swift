//
//  CareerVaultApp.swift
//  CareerVault — local vault manager for your career-context library
//

import SwiftUI

@main
struct CareerVaultApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
                .frame(minWidth: 720, minHeight: 480)
        }
        .windowResizability(.contentMinSize)
        .commands {
            CommandGroup(replacing: .newItem) { }  // suppress default File > New
        }
    }
}

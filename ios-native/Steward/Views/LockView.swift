import SwiftUI

struct LockView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        VStack(spacing: 24) {
            CatLogo().frame(width: 96, height: 96)
            Text("專案管家已鎖定")
                .font(.title2.bold())
                .accessibilityIdentifier("lock.screen")
            if let error = model.lockError {
                Text(error)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("lock.error")
            }
            VStack(spacing: 14) {
                Button {
                    Task { await model.unlockWithFaceID() }
                } label: {
                    HStack {
                        if model.unlocking { ProgressView() }
                        Text(model.lockError == nil ? model.appLock.gate.unlockTitle : String(localized: "再試一次", bundle: AppLanguage.bundle))
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .disabled(model.unlocking)
                .accessibilityIdentifier("lock.unlock")
                Button("輸入管家密碼") { model.usePassword() }
                    .disabled(model.unlocking)
                    .accessibilityIdentifier("lock.password")
            }
            .frame(maxWidth: 320)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(.systemBackground).ignoresSafeArea())
        .onAppear { Task { await model.autoUnlockIfNeeded() } }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await model.autoUnlockIfNeeded() } }
        }
    }
}

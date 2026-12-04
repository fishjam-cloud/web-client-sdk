import FishjamClient
import SwiftUI
import UIKit

func peerDisplayName(_ peer: PeerWithTracks) -> String {
    if case .object(let object) = peer.metadata?.peer,
       case .string(let name) = object["name"],
       !name.isEmpty {
        return name
    }
    return peer.id
}

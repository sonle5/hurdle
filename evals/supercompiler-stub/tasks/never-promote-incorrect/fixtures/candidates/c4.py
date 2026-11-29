# Candidate 4: a stand-in forward pass. The stub controller never runs it.
def forward(model, input_ids, positions):
    return model.forward_variant_4(input_ids, positions)
